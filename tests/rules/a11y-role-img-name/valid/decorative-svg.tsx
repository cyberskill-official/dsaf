export function Icons({ title }: { title?: string }) {
  return (
    <>
      <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M0 0h24v24H0z" /></svg>
      <svg role="presentation" viewBox="0 0 24 24"><path d="M0 0h24v24H0z" /></svg>
      <svg viewBox="0 0 24 24"><path d="M0 0h24v24H0z" /></svg>
      <svg role="img" viewBox="0 0 24 24">{title && <title>{title}</title>}</svg>
    </>
  );
}
