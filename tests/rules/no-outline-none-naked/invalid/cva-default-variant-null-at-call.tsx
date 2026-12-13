// expect: 1
import { cva } from "class-variance-authority";

export const button = cva("inline-flex items-center outline-none", {
  variants: {
    variant: {
      solid: "bg-primary text-primary-foreground focus-visible:ring-2 focus-visible:ring-ring",
      ghost: "hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
    },
  },
  defaultVariants: { variant: "solid" },
});

// cva() drops a variant passed as null, default included: this button gets the base classes only.
export const Plain = () => <button className={button({ variant: null })}>Go</button>;
