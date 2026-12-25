export type ApiMode = "mock" | "http";

/**
 * Where the app gets its data: `mock` = the in-browser simulator (default), `http` = the real
 * backend under `/api/v1` + socket.io `/rt`. The single switch point for the API client, the realtime
 * client, exports and the demo-only tools.
 */
export const apiMode: ApiMode = import.meta.env.VITE_API_MODE === "http" ? "http" : "mock";
export const isMockMode = apiMode === "mock";

/**
 * App config. The demo credentials exist only for the mock backend; the real backend has its own.
 * The condition reads `import.meta.env` directly so Vite folds it to a literal and the demo defaults are
 * dropped from an `http` build.
 */
export const config = {
  auth:
    import.meta.env.VITE_API_MODE !== "http"
      ? {
          username: import.meta.env.VITE_ASTRA_USERNAME ?? "admin",
          password: import.meta.env.VITE_ASTRA_PASSWORD ?? "astra",
        }
      : { username: "", password: "" },
  mock: {
    seed: 20260925,
    storagePrefix: "astra.mock.v1",
    latencyMs: [120, 320] as const,
  },
};
