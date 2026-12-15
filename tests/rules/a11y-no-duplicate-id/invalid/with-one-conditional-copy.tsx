// expect: 1 (one conditional copy next to an unconditional one can co-render)
export function Message({ result }: { result: boolean }) {
  return (
    <div>
      {result && <p id="msg">A</p>}
      <p id="msg">B</p>
    </div>
  );
}
