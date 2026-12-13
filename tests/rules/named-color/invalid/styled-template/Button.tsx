import styled from "styled-components";

// `color: white` in a tagged template, next to interpolated and var(--token) declarations: white has an exact token.
export const Button = styled.button`
  padding: ${(p) => p.theme.space[2]};
  background: var(--color-primary);
  border: 1px solid ${(p) => p.theme.border};
  color: white;
`;
