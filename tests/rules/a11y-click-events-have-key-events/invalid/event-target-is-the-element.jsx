// expect: 4 - the element itself matches, there is an else branch, more code runs, or the check is negated
export const Cards = ({ open }) => (
  <>
    <div className="card" onClick={(e) => { if (e.target.matches(".card")) { open(); } }}>One</div>
    <div onClick={(e) => { if (e.target.matches(".x")) { open(1); } else { open(2); } }}>Two</div>
    <div onClick={(e) => { if (e.target.matches(".x")) { open(1); } open(2); }}>Three</div>
    <div onClick={(e) => { if (!e.target.matches(".x")) { open(1); } }}>Four</div>
  </>
);
