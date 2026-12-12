export const metadata = { description: "Docs", openGraph: { title: "Docs" } };
export default function RootLayout({ children }) {
  return (<html lang="en"><body>{children}</body></html>);
}
