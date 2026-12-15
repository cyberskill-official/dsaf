// expect: 1
export default { title: "Nav" };

export const Both = () => (
  <div>
    <nav aria-label="Files">a</nav>
    <nav aria-label="Files">b</nav>
  </div>
);
