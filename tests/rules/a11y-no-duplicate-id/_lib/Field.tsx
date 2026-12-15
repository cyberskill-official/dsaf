// Shared by the component-id fixtures: `id` is forwarded to the input.
export function Field({ id, label }: { id: string; label: string }) {
  return (
    <label>
      {label}
      <input id={id} />
    </label>
  );
}
