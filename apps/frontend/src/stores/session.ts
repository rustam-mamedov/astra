import { create } from "zustand";
import { persist } from "zustand/middleware";

interface SessionState {
  username: string | null;
  signIn: (username: string) => void;
  signOut: () => void;
}

export const useSessionStore = create<SessionState>()(
  persist(
    (set) => ({
      username: null,
      signIn: (username) => set({ username }),
      signOut: () => set({ username: null }),
    }),
    { name: "astra.session" },
  ),
);
