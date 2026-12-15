import { createContext } from "react";
export const ButtonContext = createContext({ size: "md" });
export function Button() {
  return <button type="button">Go</button>;
}
