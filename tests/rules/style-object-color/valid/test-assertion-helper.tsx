// A shared test helper (not named *.test.*): the object passed to toHaveStyle() is the expected value of an assertion.
import { render } from "@testing-library/react";
import { Box } from "./Box";
export function itSupportsStyle() {
  const { container } = render(<Box style={{ color: "var(--x)" }} />);
  expect(container.firstChild).toHaveStyle({
    color: "rgb(250, 128, 114)",
    background: "olive",
  });
}
