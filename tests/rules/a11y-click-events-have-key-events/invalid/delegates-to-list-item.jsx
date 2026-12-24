// The keyboard reaches no <li>, so a handler that waits for one has no keyboard way in.
export const List = ({ go }) => (
  <ul onClick={(e) => { if (e.target.tagName === "LI") { go(e); } }}>
    <li>One</li>
  </ul>
);
