export const Btn = React.forwardRef<HTMLButtonElement, Props>((props, ref) => (
  <button ref={ref} className="btn" {...props}>bad</button>
));
