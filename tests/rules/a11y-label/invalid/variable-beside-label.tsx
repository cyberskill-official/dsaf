// expect: 1
export const A = ({ label }) => {
  const input = <input type="checkbox" />;
  return <p><label htmlFor="b">{label}</label>{input}</p>;
};
