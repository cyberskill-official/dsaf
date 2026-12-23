const Lab = ({ children }) => <label>{children}</label>;
function Field({ label, children }) {
  return <div><Lab>{label}</Lab>{children}</div>;
}
function Row({ label, children }) {
  return <label><span>{label}</span>{children}</label>;
}
export const A = () => <><Field label="City"><input type="text" name="q" /></Field><Row label="Zip"><input type="text" name="z" /></Row></>;
