import WebSocket from "ws";

/**
 * Minimal market-channel client for the probes (P8, latency): raw frames, text `PING` every 5 s, every
 * `book` snapshot's asset recorded. No reconnects — a probe wants to see the close, not hide it.
 */

export interface ProbeWs {
  /** ms from `new WebSocket` to `open`, `null` if it never opened. */
  openMs: number | null;
  /** ms from `open` to the first message. */
  firstMessageMs: number | null;
  /** Distinct assets with a `book` snapshot. */
  books: Set<string>;
  events: number;
  eventTypes: Record<string, number>;
  close: { code: number; reason: string } | null;
  errors: string[];
  /** First non-JSON text frames other than PONG (e.g. an error string), capped. */
  texts: string[];
  send(v: unknown): void;
  /** Resolves when `pred` holds, the socket closes or `ms` pass. */
  until(pred: () => boolean, ms: number, signal?: AbortSignal): Promise<void>;
  terminate(): void;
}

export function openMarketWs(url: string, timeoutMs = 10_000): Promise<ProbeWs> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let openedAt = 0;
    const ws = new WebSocket(url, { handshakeTimeout: timeoutMs });
    let ping: NodeJS.Timeout | undefined;
    const waiters = new Set<() => void>();
    const wake = () => {
      for (const w of waiters) w();
    };
    const s: ProbeWs = {
      openMs: null,
      firstMessageMs: null,
      books: new Set(),
      events: 0,
      eventTypes: {},
      close: null,
      errors: [],
      texts: [],
      send: (v) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(typeof v === "string" ? v : JSON.stringify(v));
      },
      until: (pred, ms, signal) =>
        new Promise<void>((done) => {
          const finish = () => {
            clearTimeout(timer);
            clearInterval(check);
            waiters.delete(check2);
            signal?.removeEventListener("abort", finish);
            done();
          };
          const check2 = () => {
            if (pred() || s.close) finish();
          };
          const timer = setTimeout(finish, ms);
          const check = setInterval(check2, 50);
          waiters.add(check2);
          signal?.addEventListener("abort", finish, { once: true });
          check2();
        }),
      terminate: () => {
        clearInterval(ping);
        ws.terminate();
      },
    };
    ws.on("open", () => {
      openedAt = performance.now();
      s.openMs = openedAt - t0;
      ping = setInterval(() => s.send("PING"), 5_000);
      resolve(s);
    });
    ws.on("message", (data) => {
      if (s.firstMessageMs === null && openedAt) s.firstMessageMs = performance.now() - openedAt;
      const text = data.toString();
      if (text === "PONG") return;
      let v: unknown;
      try {
        v = JSON.parse(text);
      } catch {
        if (s.texts.length < 5) s.texts.push(text.slice(0, 300));
        return;
      }
      for (const e of Array.isArray(v) ? v : [v]) {
        if (!e || typeof e !== "object") continue;
        const ev = e as Record<string, unknown>;
        const type = typeof ev.event_type === "string" ? ev.event_type : "unknown";
        s.events++;
        s.eventTypes[type] = (s.eventTypes[type] ?? 0) + 1;
        if (type === "book" && typeof ev.asset_id === "string") s.books.add(ev.asset_id);
      }
      wake();
    });
    ws.on("error", (err) => {
      if (s.errors.length < 5) s.errors.push(err.message);
      if (s.openMs === null) resolve(s);
    });
    ws.on("close", (code, reason) => {
      clearInterval(ping);
      s.close = { code, reason: reason.toString().slice(0, 200) };
      wake();
      if (s.openMs === null) resolve(s);
    });
  });
}

/** Initial market-channel subscription. */
export const subscribeMsg = (assets: readonly string[]) => ({
  assets_ids: assets,
  type: "market",
  custom_feature_enabled: true,
});
/** Incremental subscription on an open connection. */
export const addAssetsMsg = (assets: readonly string[]) => ({
  operation: "subscribe",
  assets_ids: assets,
  custom_feature_enabled: true,
});
