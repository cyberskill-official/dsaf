// expect: 2 (one per branch of the interpolation)
import styled from "styled-components";

export const Save = styled.button<{ quiet?: boolean }>`
  background: white;
  &:focus {
    outline: ${(p) => (p.quiet ? "none" : "0")};
    background-color: #fff;
  }
`;
