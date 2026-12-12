export function Head() {
  return (
    <head>
      <meta httpEquiv="content-security-policy" content="default-src 'self'" />
      <meta httpEquiv="refresh" content="foo; url=/x" />
    </head>
  );
}
