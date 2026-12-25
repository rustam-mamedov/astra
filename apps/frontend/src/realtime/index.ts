import type { Channel, RealtimeClient } from "@astra/shared";
import { SocketRealtime } from "@/api/socket";
import { apiMode } from "@/app/config";
import { useConnectionStore } from "@/stores/connection";
import { useSessionStore } from "@/stores/session";
import { mockRealtime } from "./mock";

type ResyncListener = (channel: Channel) => void;
const resyncListeners = new Set<ResyncListener>();

/**
 * Registers a listener called after a channel was subscribed, for the first time or again (a gap, a new engine
 * epoch, a reconnect): it refetches the queries the channel feeds. Only the socket client calls it; the in-memory
 * mock never loses events.
 */
export function onRealtimeResync(listener: ResyncListener): () => void {
  resyncListeners.add(listener);
  return () => resyncListeners.delete(listener);
}

function createSocketRealtime(): SocketRealtime {
  const client = new SocketRealtime({
    onState: (state) => useConnectionStore.getState().setState(state),
    onResync: (channel) => resyncListeners.forEach((l) => l(channel)),
    // The server no longer knows this session: back to the login page.
    onUnauthorized: () => useSessionStore.getState().signOut(),
  });
  // The handshake needs the session cookie: connect while signed in, disconnect on logout.
  client.setEnabled(!!useSessionStore.getState().username);
  useSessionStore.subscribe((s, prev) => {
    if (!!s.username !== !!prev.username) client.setEnabled(!!s.username);
  });
  if (typeof window !== "undefined") {
    window.addEventListener("online", () => client.handleNetwork(true));
    window.addEventListener("offline", () => client.handleNetwork(false));
  }
  return client;
}

/**
 * The app-wide RealtimeClient, picked by `apiMode` (`@/app/config`): the socket.io client of the
 * real backend (`http`) or the in-memory mock (`mock`). Components and `app/realtime-sync.ts` only see
 * the shared `RealtimeClient` interface, so both modes use the same event → cache mapping.
 */
export const realtime: RealtimeClient = apiMode === "http" ? createSocketRealtime() : mockRealtime;

if (import.meta.env.VITE_API_MODE !== "http") {
  // Subscribing before `ensureMockReady()` finished (e.g. in tests or storybook-like entry points) still boots the mock.
  mockRealtime.onFirstSubscribe = () => {
    void import("@/mock").then((m) => m.ensureMockReady());
  };
}
