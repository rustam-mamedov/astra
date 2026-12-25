import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** Where `pnpm dev:backend` listens (api + socket.io). */
const BACKEND = "http://localhost:3000";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    // `VITE_API_MODE=http`: the app calls same-origin `/api` and `/socket.io`; the dev server forwards
    // them to the backend. The browser `Origin` is kept (the backend checks it against PUBLIC_ORIGIN).
    proxy: {
      "/api": { target: BACKEND },
      "/socket.io": { target: BACKEND, ws: true },
    },
  },
  // The licence texts of the bundled packages ship with the build; the fonts' is in `public/`.
  build: { license: { fileName: "third-party-licenses.txt" } },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
      // Bundle the workspace package from source in dev and build alike: a clean checkout has no
      // packages/shared/dist, and the build must not depend on a stale one.
      "@astra/shared": path.resolve(import.meta.dirname, "../../packages/shared/src/index.ts"),
    },
  },
});
