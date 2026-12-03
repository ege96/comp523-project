import CircularProgress from "@mui/material/CircularProgress";
import Container from "@mui/material/Container";
import { Navigate, Outlet } from "@tanstack/react-router";

import { useLiveAdminUpdates } from "../admin/live";
import { useAuth } from "../auth/useAuth";

/** Admin pages for admins only; the API checks every admin request regardless. */
export function AdminGate() {
  const { state } = useAuth();
  if (state.status === "loading" || (state.status === "signedIn" && state.role === "checking")) {
    return (
      <Container sx={{ py: 6 }}>
        <CircularProgress aria-label="Checking sign-in" />
      </Container>
    );
  }
  if (state.status !== "signedIn" || state.role !== "admin")
    return <Navigate to="/signin" replace />;
  return (
    <>
      <LiveAdminUpdates />
      <Outlet />
    </>
  );
}

/** One live-updates connection for every admin page, kept across page changes. */
function LiveAdminUpdates() {
  useLiveAdminUpdates();
  return null;
}
