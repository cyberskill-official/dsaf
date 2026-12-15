// The handler only cancels placeholder link navigation inside the container; it activates nothing.
export const Examples = ({ children }: { children: React.ReactNode }) => (
  <div
    onClick={(e) => {
      if ((e.target as HTMLElement).closest("a")) e.preventDefault();
    }}
  >
    {children}
  </div>
);
