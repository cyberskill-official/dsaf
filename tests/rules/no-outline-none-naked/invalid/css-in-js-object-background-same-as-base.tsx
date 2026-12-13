// expect: 1
import styled from "styled-components";

export const Save = styled.button({
  background: "white",
  "&:focus": { outline: "none", backgroundColor: "#fff" },
});
