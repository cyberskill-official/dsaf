export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en_US">
      <body>{children}</body>
    </html>
  );
}
