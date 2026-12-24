export const List = ({ go }) => (
  <ul onClick={(e) => { if (e.target.matches(".item")) { go(e); } }}>
    <li className="item">One</li>
  </ul>
);
