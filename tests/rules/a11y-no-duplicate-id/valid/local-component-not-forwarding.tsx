// `id` on <Tab> is the component's own key: it is rendered as data-tab, never as a DOM id.
function Tab({ id, label }: { id: string; label: string }) {
  return <button data-tab={id}>{label}</button>;
}
export const Tabs = () => (
  <div>
    <Tab id="one" label="One" />
    <Tab id="one" label="One again" />
  </div>
);
