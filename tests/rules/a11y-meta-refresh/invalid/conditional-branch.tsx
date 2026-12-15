// expect: 1
export function Head({ c }: { c: boolean }) {
  return <head>{c ? <meta httpEquiv="refresh" content="0;url=/" /> : <meta httpEquiv="refresh" content="5" />}</head>;
}
