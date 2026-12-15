import classes from "./Button.module.css";
export function Button({ size = "md" }: { size?: string }) {
  return <button className={classes.root} style={{ ["--button-height" as string]: `var(--button-height-${size})` }}>Go</button>;
}
