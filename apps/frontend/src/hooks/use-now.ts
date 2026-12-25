import { useSyncExternalStore } from "react";

const TICK_MS = 30_000;

let now = Date.now();
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

/** Fires just after every whole half-minute, so a tick always lands at the start of a minute. */
function arm(): void {
  timer = setTimeout(
    () => {
      now = Date.now();
      arm();
      for (const listener of listeners) listener();
    },
    TICK_MS - (Date.now() % TICK_MS) + 50,
  );
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    now = Date.now();
    arm();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) clearTimeout(timer);
  };
}

/**
 * Current time (ms) from one timer shared by every component: uptimes, "5 min ago" and trading schedule states, which
 * only change on a minute, update on time without a ticker per table row.
 */
export function useNow(): number {
  // The third argument is for static rendering (tests), where nothing subscribes and no timer runs.
  return useSyncExternalStore(subscribe, () => now, Date.now);
}
