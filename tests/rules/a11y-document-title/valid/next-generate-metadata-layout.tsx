export async function generateMetadata() {
  return { title: "Acme" };
}
export default function RootLayout({ children }) {
  return (<html lang="en"><body>{children}</body></html>);
}
