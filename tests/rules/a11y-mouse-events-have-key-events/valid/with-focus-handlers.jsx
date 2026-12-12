export function Help({ show, hide }) {
  return (
    <a href="/help" onMouseOver={show} onMouseOut={hide} onFocus={show} onBlur={hide}>
      Help
    </a>
  );
}
