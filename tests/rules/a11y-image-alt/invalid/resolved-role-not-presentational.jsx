// expect: 1 (the const role is "img", which does not excuse the missing alt)
const ROLE = "img";
export const I = () => <img src="/chart.png" role={ROLE} />;
