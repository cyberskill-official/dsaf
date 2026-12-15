import * as React from "react";
// A radio, a role=button div and a tab button never host an IME composition.
export function Rating({ onChange }: { onChange: (v: number) => void }) {
  return <input type="radio" onKeyDown={(event) => (event.key === " " || event.key === "Enter") && onChange(1)} />;
}
export function Reshuffle({ onAct }: { onAct: () => void }) {
  return (
    <div role="button" tabIndex={0} onClick={onAct} onKeyDown={(event) => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onAct(); }
    }} />
  );
}
export function Tab({ onSelect }: { onSelect: () => void }) {
  return (
    <button type="button" role="tab" onKeyDown={(event) => {
      if (event.key === "Enter") onSelect();
    }}>Tab</button>
  );
}
