// A foreground token at 50% opacity or less is a tint (hover wash, skeleton, divider), not a surface behind text.
export const A = () => <div className="bg-muted-foreground/15 hover:bg-foreground/5 border-foreground/10 bg-foreground/[0.3]" />;
