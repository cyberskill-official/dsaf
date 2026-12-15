// expect: 2
import * as React from "react";
// A text input that commits on Enter, and a wrapper that stops propagation but also submits.
export function TitleEditor({ onCommit }: { onCommit: (v: string) => void }) {
  return <input type="text" onKeyDown={(event) => { if (event.key === "Enter") onCommit(event.currentTarget.value); }} />;
}
export function Wrapper({ onSubmit }: { onSubmit: () => void }) {
  return (
    <div onKeyDown={(event) => {
      if (event.key === "Enter") {
        event.stopPropagation();
        onSubmit();
      }
    }}>
      <input type="text" />
    </div>
  );
}
