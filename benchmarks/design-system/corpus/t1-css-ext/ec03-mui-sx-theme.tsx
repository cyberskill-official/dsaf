import Box from "@mui/material/Box";

export function Panel({ children }: { children: React.ReactNode }) {
  return <Box sx={{ bgcolor: "primary.main", color: "text.primary", p: 2 }}>{children}</Box>;
}
