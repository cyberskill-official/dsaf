// expect: 1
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

// The ring at the call site is conditional and the hover colour is no focus indicator: some renders have no ring.
export const Plain = ({ active }: { active: boolean }) => (
  <button className={cn(button({ variant: null }), active && "focus-visible:ring-2", "hover:bg-accent")}>Go</button>
);
