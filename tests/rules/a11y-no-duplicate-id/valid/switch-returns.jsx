function A({ m }) {
  switch (m) {
    case "a":
      return <p id="x">1</p>;
    case "b":
      return (<p id="x">2</p>);
    default:
      return <p id="x">3</p>;
  }
}
