// "surface" here names a tonal palette (50..950), its light/dark pairings and its contrast colours, not a role.
export const A = () => (
  <p className="text-surface-800-200">
    <a className="text-surface-contrast-50-950">Link</a>
    <span className="text-surface-950 border-surface-200">Note</span>
  </p>
);
