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

function Button({ variant, className, ...props }) {
  return <button className={cn(buttonVariants({ variant, className }))} {...props} />;
}

// The variant is dropped, but the use passes its own ring in className, which the component hands to cva().
export const Plain = () => (
  <Button variant={null} className="focus-visible:ring-2 focus-visible:ring-red-500">
    Go
  </Button>
);
