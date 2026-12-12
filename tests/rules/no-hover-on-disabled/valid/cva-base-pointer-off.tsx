import { cva } from "class-variance-authority";
export const buttonVariants = cva("inline-flex items-center disabled:pointer-events-none disabled:opacity-50", {
  variants: { variant: { primary: "bg-primary text-primary-foreground hover:bg-primary/90" } },
});
