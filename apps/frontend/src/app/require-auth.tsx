import { Navigate, Outlet, useLocation } from "react-router";
import { useSessionStore } from "@/stores/session";

/** Layout route guarding everything except /login. */
export function RequireAuth() {
  const username = useSessionStore((s) => s.username);
  const location = useLocation();
  if (!username) return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  return <Outlet />;
}
