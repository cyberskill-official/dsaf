// Each story export renders on its own, so the same id in two stories never co-renders.
export default { title: "Toggle" };

export const Small = () => (
  <div>
    <span id="toggle-label">Small</span>
  </div>
);

export const Large = () => (
  <div>
    <span id="toggle-label">Large</span>
  </div>
);
