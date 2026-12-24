// The <li> only catches the click of its link: the keyboard fires the same click on the link.
export const Pages = ({ pages, go }) => (
  <ul>
    {pages.map((v) => (
      <li key={v} className="page-item" onClick={() => go(v)}>
        <a className="page-link" href="">{v + 1}</a>
      </li>
    ))}
  </ul>
);
