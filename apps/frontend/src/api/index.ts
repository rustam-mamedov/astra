import type { AstraApi } from "@astra/shared";
import { apiMode } from "@/app/config";
import { useSessionStore } from "@/stores/session";
import { createHttpApi } from "./http";

let impl: AstraApi | null =
  apiMode === "http"
    ? createHttpApi({
        // A 401 on any call means the session is gone (expired, logged out elsewhere): back to login.
        onUnauthorized: () => useSessionStore.getState().signOut(),
      })
    : null;

/**
 * `mock` mode: loads the in-browser mock backend. `main.tsx` awaits it before the first render; the mock
 * is a separate chunk, so an `http` build never loads it.
 */
export async function installMockApi(): Promise<void> {
  // `import.meta.env` directly: Vite folds it and drops the mock chunk from an `http` build.
  if (import.meta.env.VITE_API_MODE !== "http") impl ??= (await import("./mock")).mockApi;
}

/**
 * The API client used by the app, picked by `apiMode` (`VITE_API_MODE`, `@/app/config`): the real
 * backend over HTTP (`http`) or the in-browser mock backend (`mock`, the default, see `installMockApi`).
 * Both implement the shared `AstraApi` and throw the shared `ApiError`.
 */
export const api: AstraApi = new Proxy({} as AstraApi, {
  get(_, key) {
    if (!impl) throw new Error("The mock API is not installed yet");
    return impl[key as keyof AstraApi];
  },
});
