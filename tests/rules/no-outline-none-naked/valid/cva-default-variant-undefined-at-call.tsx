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

// undefined falls back to the default variant, and a null for another key leaves this one alone.
export const Plain = () => <button className={button({ variant: undefined, size: null })}>Go</button>;
export const Ghost = () => <button className={button({ variant: "ghost" })}>Go</button>;
