function Field({ label, children }) {
  return <div><span>{label}</span>{children}</div>;
}
export const A = () => <Field label="City"><input type="text" name="q" /></Field>;
