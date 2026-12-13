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

export function Button({ variant = "solid", className, ...props }) {
  return <button className={cn(buttonVariants({ variant, className }))} {...props} />;
}

// No prop and an explicit undefined both give the default variant; "ghost" draws its own ring.
export const A = () => <Button>Go</Button>;
export const B = () => <Button variant={undefined}>Go</Button>;
export const C = () => <Button variant="ghost">Go</Button>;
