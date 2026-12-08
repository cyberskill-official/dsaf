export default function Root({ locale, children }) {
  return <html lang={locale}><body>{children}</body></html>;
}
