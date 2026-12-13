import { cva } from "class-variance-authority";
import { cn } from "./utils";

export const button = cva("inline-flex items-center outline-none", {
  variants: {
    variant: {
      solid: "bg-primary text-primary-foreground focus-visible:ring-2 focus-visible:ring-ring",
      ghost: "hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
    },
  },
  defaultVariants: { variant: "solid" },
});

// The variant is dropped, but the call site adds its own ring as a plain string argument of the class helper.
export const Plain = () => (
  <button className={cn(button({ variant: null }), "focus-visible:ring-2 focus-visible:ring-red-500")}>Go</button>
);
