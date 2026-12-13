// expect: 1
import { cva } from "class-variance-authority";

const buttonVariants = cva("inline-flex items-center outline-none", {
  variants: {
    variant: {
      solid: "bg-primary text-primary-foreground focus-visible:ring-2 focus-visible:ring-ring",
      ghost: "hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
    },
  },
  defaultVariants: { variant: "solid" },
});

const Button = ({ variant: tone, children }) => <button className={buttonVariants({ variant: tone })}>{children}</button>;

// The ring in className never reaches the element: this component does not hand className on.
export const Plain = () => (
  <Button variant={null} className="focus-visible:ring-2 focus-visible:ring-red-500">
    Go
  </Button>
);
