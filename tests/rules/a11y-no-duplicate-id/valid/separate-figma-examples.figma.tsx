// Each figma.connect example is its own snippet.
import figma from "@figma/code-connect";
import { Button } from "./Button";

figma.connect(Button, "https://www.figma.com/file/x?node-id=1", {
  example: () => <span id="hint">Primary</span>,
})

figma.connect(Button, "https://www.figma.com/file/x?node-id=2", {
  example: () => <span id="hint">Secondary</span>,
})
