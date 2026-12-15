import * as React from "react";
// The props types cannot carry className, so the spread never replaces the static class.
export const ShortcutKey = (props: { children: React.ReactNode }) => <kbd className="key" {...props} />;
export const Triggers = ({
  children,
  ...rest
}: { children: React.ReactNode } & Omit<React.RefAttributes<HTMLDivElement>, "onSelect">) => (
  <div className="triggers" {...rest}>
    {children}
  </div>
);
