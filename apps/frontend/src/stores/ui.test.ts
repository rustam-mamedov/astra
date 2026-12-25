import { afterEach, describe, expect, it, vi } from "vitest";

/* `astra.ui` gained `group`; a state saved before that rehydrates to all bots. */

async function storeWith(persisted: unknown) {
  const store = new Map<string, string>([["astra.ui", JSON.stringify(persisted)]]);
  // zustand's default storage is `window.localStorage`.
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
    addEventListener: () => {},
  });
  // Fresh module: persist reads the storage when the store is created.
  vi.resetModules();
  const { useUiStore } = await import("./ui");
  await useUiStore.persist.rehydrate();
  return useUiStore.getState();
}

afterEach(() => vi.unstubAllGlobals());

describe("remembered ui state", () => {
  it("a state saved before groups existed rehydrates to all bots", async () => {
    const state = await storeWith({
      state: { theme: "light", sidebarCollapsed: true, recent: ["bot:b1"] },
      version: 0,
    });
    expect(state).toMatchObject({ theme: "light", sidebarCollapsed: true, recent: ["bot:b1"], group: "all" });
  });

  it("a saved group comes back", async () => {
    expect((await storeWith({ state: { theme: "dark", group: "grp_core" }, version: 0 })).group).toBe("grp_core");
  });
});
