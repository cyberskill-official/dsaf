// expect: 1 (the module-level style object applied to an element; the toHaveStyle() argument is an assertion)
const boxStyle = { color: "rgb(250, 128, 114)", padding: "4px" };
export const Box = () => <div style={boxStyle} />;
export const check = (el: Element) => expect(el).toHaveStyle({ color: "rgb(250, 128, 114)", padding: "4px" });
