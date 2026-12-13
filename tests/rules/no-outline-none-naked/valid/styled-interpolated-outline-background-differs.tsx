import styled from "styled-components";

export const Save = styled.button<{ quiet?: boolean }>`
  background: white;
  &:focus {
    outline: ${(p) => (p.quiet ? "none" : "0")};
    background-color: #1e3a8a;
    color: white;
  }
`;
