// expect: 1
import { cva } from "class-variance-authority";
import { cn } from "./utils";

const buttonVariants = cva("inline-flex items-center outline-none", {
  variants: {
    variant: {
      solid: "bg-primary text-primary-foreground focus-visible:ring-2 focus-visible:ring-ring",
      ghost: "hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
    },
  },
  defaultVariants: { variant: "solid" },
});

export function Button({ variant, className, ...props }) {
  return <button className={cn(buttonVariants({ variant, className }))} {...props} />;
}

// The component hands the prop to cva() unchanged, and cva() drops a null variant, default included.
export const Plain = () => <Button variant={null}>Go</Button>;
