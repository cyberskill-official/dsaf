import figma from "@figma/code-connect";
import { Button } from "./Button";

figma.connect(Button, "https://www.figma.com/design/abc?node-id=1-2", { example: () => <Button /> });
