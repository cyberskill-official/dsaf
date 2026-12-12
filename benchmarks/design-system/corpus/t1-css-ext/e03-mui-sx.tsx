import Box from "@mui/material/Box";

export function Panel({ children }: { children: React.ReactNode }) {
  return <Box sx={{ bgcolor: "#e0f2fe", p: 2 }}>{children}</Box>;
}
