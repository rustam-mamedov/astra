import { Worker, type WorkerOptions } from "node:worker_threads";

/**
 * Spawns a worker thread whose entry is a sibling module of `fromUrl` (pass `import.meta.url`).
 * Built code (`dist/*.js`) runs the `.js` entry as is; sources (`.ts`, vitest / `pnpm dev`) run the `.ts` entry
 * through the SWC register hook with the `development` condition, like the dev scripts.
 */
export function spawnWorker(fromUrl: string, entry: string, opts: WorkerOptions = {}): Worker {
  const ts = fromUrl.endsWith(".ts");
  const url = new URL(`./${entry}.${ts ? "ts" : "js"}`, fromUrl);
  const execArgv = ts
    ? ["--conditions=development", "--import", "@swc-node/register/esm-register", ...(opts.execArgv ?? [])]
    : opts.execArgv;
  return new Worker(url, { ...opts, ...(execArgv ? { execArgv } : {}) });
}
