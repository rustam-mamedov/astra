/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** `mock` (default) or `http` — see `.env.example` and `src/app/config.ts`. */
  readonly VITE_API_MODE?: "mock" | "http";
  /** Mock mode only: demo login. */
  readonly VITE_ASTRA_USERNAME?: string;
  readonly VITE_ASTRA_PASSWORD?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
