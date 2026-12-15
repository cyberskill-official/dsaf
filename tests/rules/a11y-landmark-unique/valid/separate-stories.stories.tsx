// Each story renders alone, so one unlabelled nav per story is not a second landmark.
export default { title: "Nav" };

export const First = () => <nav>a</nav>;

export const Second = () => <nav>b</nav>;
