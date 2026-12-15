import * as React from "react";
// The handler only keeps navigation keys away from an ancestor; it commits and cancels nothing.
export function Isolate({ children }: { children: React.ReactNode }) {
  return (
    <div onKeyDown={(event) => {
      if (["ArrowLeft", "ArrowRight", "Enter"].includes(event.key)) {
        event.stopPropagation();
      }
    }}>
      <input type="text" />
      {children}
    </div>
  );
}
