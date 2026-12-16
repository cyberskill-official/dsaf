export function Head({ c }: { c: boolean }) {
  return <head>{c ? <meta httpEquiv="refresh" content="0;url=/a" /> : <meta httpEquiv="refresh" content="0;url=/b" />}</head>;
}
