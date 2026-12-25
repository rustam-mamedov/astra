import type { ConnectionState } from "@astra/shared";
import { create } from "zustand";

interface ConnectionStoreState {
  state: ConnectionState;
  /** Written only by the RealtimeClient implementation. */
  setState: (state: ConnectionState) => void;
}

export const useConnectionStore = create<ConnectionStoreState>()((set) => ({
  state: "live",
  setState: (state) => set({ state }),
}));
