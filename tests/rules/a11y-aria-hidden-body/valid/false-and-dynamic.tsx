export default function RootLayout({ children, modal }: { children: React.ReactNode; modal: boolean }) {
  return (
    <html lang="en">
      <body aria-hidden="false">
        <div aria-hidden={modal}>{children}</div>
      </body>
    </html>
  );
}
