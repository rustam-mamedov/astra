import { useNavigate } from "react-router";
import { toast } from "sonner";
import { api } from "@/api";
import { useSessionStore } from "@/stores/session";

/**
 * Logs out: ends the server session (which also closes its sockets), then clears the local session and goes to
 * /login. The local sign-out happens even if the request fails, but then the cookie is still valid, so say it.
 */
export function useLogout(): () => void {
  const navigate = useNavigate();
  return () => {
    void api.auth
      .logout()
      .catch(() => {
        toast.error(
          "The server did not confirm the logout, so this session may still be open. Sign in and log out again.",
        );
      })
      .finally(() => {
        useSessionStore.getState().signOut();
        void navigate("/login", { replace: true });
      });
  };
}
