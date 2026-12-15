// expect: 1
import * as React from "react";
// HTMLAttributes includes className: a caller className replaces the static one.
export const Triggers = ({
  children,
  ...rest
}: { children: React.ReactNode } & React.HTMLAttributes<HTMLDivElement>) => (
  <div className="triggers" {...rest}>
    {children}
  </div>
);
