import { randomBytes } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";

/**
 * Frontend smoke:
 * - `sim`: the `http` build (`vite preview`, which proxies `/api` and `/socket.io` like the dev server) against the real
 *   api + engine in sim (`pnpm --filter @astra/backend ui:sim-stack`) — login, bots list, bot page updating live;
 *   `E2E_PORT` moves the dashboard to another port;
 * - `prod`: read-only against a deployed instance: `ASTRA_URL` (such as https://astra.example.com), `ASTRA_USERNAME` and
 *   `ASTRA_PASSWORD` from the environment — every page loads its data, nothing is clicked that changes state.
 */
const target = process.env.E2E_TARGET === "prod" ? "prod" : "sim";
const SIM_PORT = Number(process.env.E2E_PORT ?? 4173);
// One admin password per run for the throwaway sim stack; workers inherit it from the runner's environment.
process.env.UI_ADMIN_PASSWORD ??= randomBytes(18).toString("base64url");

export default defineConfig({
  testDir: "e2e",
  testMatch: "*.e2e.ts",
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: "list",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: target === "prod" ? process.env.ASTRA_URL : `http://localhost:${SIM_PORT}`,
    // A trace records typed values and a screenshot shows the real account: neither is kept for production.
    trace: target === "prod" ? "off" : "retain-on-failure",
    screenshot: target === "prod" ? "off" : "only-on-failure",
  },
  projects: [{ name: target, grep: target === "prod" ? /@prod/ : /@sim/ }],
  webServer:
    target === "prod"
      ? undefined
      : [
          {
            // `node` directly (not through pnpm): the runner's SIGTERM must reach the stack so it tears down its containers.
            command: "node --conditions=development --import @swc-node/register/esm-register test/ui/sim-stack.ts",
            cwd: "../backend",
            env: { UI_API_PORT: "3000", UI_ORIGIN: `http://localhost:${SIM_PORT}` },
            wait: { stdout: /SIM STACK READY/ },
            timeout: 240_000,
            gracefulShutdown: { signal: "SIGTERM", timeout: 30_000 },
            stdout: "pipe",
            reuseExistingServer: false,
          },
          {
            command: `tsc -p tsconfig.app.json && vite build && exec vite preview --port ${SIM_PORT} --strictPort`,
            env: { VITE_API_MODE: "http" },
            url: `http://localhost:${SIM_PORT}`,
            timeout: 180_000,
            reuseExistingServer: false,
          },
        ],
});
