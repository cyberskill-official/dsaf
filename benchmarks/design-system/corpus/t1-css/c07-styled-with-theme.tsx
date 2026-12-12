import styled from "styled-components";

export const Panel = styled.section`
  color: var(--color-text);
  background: ${({ theme }) => theme.color.surface};
  padding: var(--space-4);
`;
