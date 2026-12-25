import "@/index.css";
import "@/stores/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router/dom";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { api, installMockApi } from "@/api";
import { queryClient } from "@/lib/query";
import { useSessionStore } from "@/stores/session";
import { router } from "./router";
import { startRealtimeSync } from "./realtime-sync";

async function boot() {
  // `import.meta.env` directly: Vite folds it, so an `http` build has no mock chunk at all.
  if (import.meta.env.VITE_API_MODE !== "http") {
    // Restore the IndexedDB snapshot (or generate the seed) and start the simulator before first render.
    await installMockApi();
    const { ensureMockReady } = await import("@/mock");
    await ensureMockReady();
  } else {
    await restoreSession();
  }
  startRealtimeSync(queryClient);
  // Logged out or expired: balances and positions must not stay in memory behind the login page.
  useSessionStore.subscribe((now, before) => {
    if (before.username && !now.username) queryClient.clear();
  });

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider delayDuration={250}>
          <RouterProvider router={router} />
          <Toaster />
        </TooltipProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

/**
 * `http` mode: the persisted username is only a hint; the session cookie decides (`GET /auth/me`).
 * When the server is unreachable the hint is kept and the app shows its offline / error states.
 */
async function restoreSession() {
  const session = useSessionStore.getState();
  try {
    const me = await api.auth.me();
    if (me) session.signIn(me.username);
    else session.signOut();
  } catch {
    // Network error / backend down: keep the current state.
  }
}

void boot();
