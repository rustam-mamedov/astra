import type { GroupFilter } from "@astra/shared";
import { create } from "zustand";
import { persist } from "zustand/middleware";

export type Theme = "dark" | "light";

interface UiState {
  theme: Theme;
  sidebarCollapsed: boolean;
  /** Entities opened from ⌘K, newest first ("bot:<id>", "account:<id>", "strategy:<id>"). */
  recent: string[];
  /**
   * Bot-group view, shared by the sidebar switcher, /bots, Leaderboard and Overview. Remembered on purpose
   * (unlike the URL-only Live/Paper scope): a personal folder view, not a money mode. Read it through
   * `useActiveGroup()` — a deleted group shows as `all` without being written back.
   */
  group: GroupFilter;
  setTheme: (theme: Theme) => void;
  toggleSidebar: () => void;
  pushRecent: (key: string) => void;
  setGroup: (group: GroupFilter) => void;
}

export const useUiStore = create<UiState>()(
  persist(
    (set) => ({
      theme: "dark",
      sidebarCollapsed: false,
      recent: [],
      group: "all",
      setTheme: (theme) => set({ theme }),
      toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
      pushRecent: (key) => set((s) => ({ recent: [key, ...s.recent.filter((k) => k !== key)].slice(0, 5) })),
      setGroup: (group) => set({ group }),
    }),
    { name: "astra.ui" },
  ),
);

function applyTheme(theme: Theme) {
  // Node tests import the store through `hooks/queries` (DEC-056 group view): no document there.
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("dark", theme === "dark");
  document.documentElement.style.colorScheme = theme;
}
applyTheme(useUiStore.getState().theme);
useUiStore.subscribe((s) => applyTheme(s.theme));

// Another tab changed the group (or theme): follow it.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === "astra.ui") void useUiStore.persist.rehydrate();
  });
}
