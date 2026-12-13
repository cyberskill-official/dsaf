import styled, { css } from "styled-components";

const label = "white"; // a named color in a JS string is data, not a declaration
// color: white;

export const Note = styled.p`
  color: ${(p) => p.theme.text};
  background: ${(p) => (p.inverted ? "white" : "black")};
  /* color: white; */
  content: "white";
  border-color: transparent;
  outline-color: currentColor;
  fill: inherit;
  background-image: url("white.png");
`;

export const muted = css`
  color: var(--color-on-primary, white);
`;

export { label };
