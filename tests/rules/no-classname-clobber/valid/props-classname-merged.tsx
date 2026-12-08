export const Btn = React.forwardRef<HTMLButtonElement, Props>((props, ref) => (
  <button ref={ref} {...props} className={cn("btn", props.className)}>ok</button>
));
