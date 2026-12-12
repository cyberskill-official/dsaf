export function Headings({ html, props }) {
  return (
    <>
      <h2 aria-label="Account settings" />
      <h3 dangerouslySetInnerHTML={{ __html: html }} />
      <h4 {...props} />
    </>
  );
}
