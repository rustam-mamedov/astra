import { loadDb } from "./db";
import { reconcileOnLoad, startEngine } from "./engine";

let ready: Promise<void> | null = null;

/**
 * Restores the demo snapshot from IndexedDB (or generates the seed), reconciles the time the tab was
 * closed and starts the simulator. Idempotent — every API call awaits it.
 */
export function ensureMockReady(): Promise<void> {
  ready ??= (async () => {
    const { restored } = await loadDb();
    reconcileOnLoad(restored);
    startEngine();
  })();
  return ready;
}

export { resetDemoData } from "./devtools";
