export const Btn = React.forwardRef<HTMLButtonElement, Props>((props, ref) => (
  <button ref={ref} {...props} className="btn">bad</button>
));
