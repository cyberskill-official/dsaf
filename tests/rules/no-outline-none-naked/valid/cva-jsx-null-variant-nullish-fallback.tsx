import { cva } from "class-variance-authority";

const buttonVariants = cva("inline-flex items-center outline-none", {
  variants: {
    variant: {
      solid: "bg-primary text-primary-foreground focus-visible:ring-2 focus-visible:ring-ring",
      ghost: "hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
    },
  },
  defaultVariants: { variant: "solid" },
});

// The component turns null into "solid" before the call, so cva() never sees null.
function Button({ variant, children }) {
  return <button className={buttonVariants({ variant: variant ?? "solid" })}>{children}</button>;
}

export const Plain = () => <Button variant={null}>Go</Button>;
