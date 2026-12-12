import type { Metadata } from "next";
export const metadata: Metadata = { title: { default: "Acme", template: "%s | Acme" } };
export default function RootLayout({ children }) {
  return (<html lang="en"><head /><body>{children}</body></html>);
}
