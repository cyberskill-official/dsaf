export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body aria-hidden="true">{children}</body>
    </html>
  );
}
