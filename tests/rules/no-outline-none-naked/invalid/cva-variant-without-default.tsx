import { cva } from "class-variance-authority";

export const button = cva("inline-flex items-center outline-none", {
  variants: {
    variant: {
      solid: "bg-primary focus-visible:ring-2",
      ghost: "hover:bg-accent focus-visible:ring-2",
    },
  },
});
