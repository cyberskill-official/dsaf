export function Doc({ children }) {
  return (
    <html lang="en">
      <body aria-hidden={true}>{children}</body>
    </html>
  );
}
