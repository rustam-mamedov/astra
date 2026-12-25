import swc from "unplugin-swc";
import { defineConfig } from "vitest/config";

// SWC (not esbuild) so that decorator metadata — Nest DI — works in tests; `development` resolves
// `@astra/shared` to its TypeScript sources. The projects inherit both.
export default defineConfig({
  plugins: [swc.vite({ configFile: ".swcrc" })],
  resolve: { conditions: ["development"] },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["src/**/*.test.ts", "bench/**/*.test.ts"],
          environment: "node",
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          include: ["test/integration/**/*.test.ts"],
          environment: "node",
          globalSetup: ["test/integration/global-setup.ts"],
          // One Postgres + Redis for the whole run: files run one after another.
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 180_000,
        },
      },
      {
        extends: true,
        test: {
          // api + engine + sim exchange + replay; each file starts its own stack.
          name: "e2e",
          include: ["test/e2e/**/*.test.ts"],
          environment: "node",
          globalSetup: ["test/integration/global-setup.ts"],
          fileParallelism: false,
          testTimeout: 120_000,
          hookTimeout: 180_000,
        },
      },
    ],
  },
});
