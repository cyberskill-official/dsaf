// expect: 1
import * as React from "react";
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

export const Button = React.forwardRef<HTMLButtonElement, React.ComponentProps<"button"> & { variant?: "solid" | "ghost" | null }>(
  ({ variant = "solid", className, ...props }, ref) => (
    <button ref={ref} className={cn(buttonVariants({ variant }), className)} {...props} />
  )
);

// A JS parameter default applies to undefined only: null still reaches cva(), which drops the variant.
export const Plain = () => <Button variant={null}>Go</Button>;
