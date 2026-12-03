import Box from "@mui/material/Box";
import Container from "@mui/material/Container";
import type { ReactNode } from "react";

/** The band under the header with a page's title and search box. */
export function Plate({ children, pb = { xs: 4, md: 5 } }: { children: ReactNode; pb?: object }) {
  return (
    <Box sx={{ pt: { xs: 4, md: 6 }, pb, borderBottom: 1, borderColor: "divider" }}>
      <Container>{children}</Container>
    </Box>
  );
}
