// Copies that can never render together: `x === "a" &&` next to `x === "b" &&`, and the two arms of one ternary.
export function Validation({ result }: { result: "bad" | "ok" | null }) {
  return (
    <div>
      {result === "bad" && <p id="handle-validation">Cannot contain spaces</p>}
      {result === "ok" && <p id="handle-validation">Valid name</p>}
      {result ? <span id="state">set</span> : <span id="state">unset</span>}
    </div>
  );
}
