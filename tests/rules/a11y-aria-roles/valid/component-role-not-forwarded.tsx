// The component renders its `role` prop as data-role only.
function Message({ role, text }: { role: "user" | "assistant"; text: string }) {
  return <p data-role={role}>{text}</p>;
}
export const Thread = () => <Message role="assistant" text="Hello" />;
