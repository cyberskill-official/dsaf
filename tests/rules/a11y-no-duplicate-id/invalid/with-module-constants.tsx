// expect: 1 (a plain module keeps one scope: icon constants render side by side in a toolbar)
export const AlignTopIcon = (
  <svg viewBox="0 0 20 20" aria-hidden="true">
    <defs><clipPath id="a"><path d="M0 0h20v20H0z" /></clipPath></defs>
  </svg>
);
export const AlignBottomIcon = (
  <svg viewBox="0 0 20 20" aria-hidden="true">
    <defs><clipPath id="a"><path d="M0 0h20v20H0z" /></clipPath></defs>
  </svg>
);
