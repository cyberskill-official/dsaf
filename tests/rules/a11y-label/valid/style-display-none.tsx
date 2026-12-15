// A file input hidden with an inline display:none style is not rendered; the labelled button opens it.
import { useRef } from "react";
export function Upload() {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" onClick={() => ref.current?.click()}>Upload image</button>
      <input type="file" ref={ref} style={{ display: "none" }} />
    </>
  );
}
