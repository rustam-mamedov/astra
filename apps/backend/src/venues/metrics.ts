import { Counter, Gauge, Histogram, Registry } from "prom-client";

/** Metrics of the venue clients. One set per registry. */
export interface VenueMetrics {
  httpDuration: Histogram<"service" | "route" | "status">;
  httpQueueWait: Histogram<"service">;
  rateLimitWouldReject: Counter<"service" | "route">;
  wsConnected: Gauge<"ws">;
  wsReconnects: Counter<"ws">;
  wsMessages: Counter<"ws">;
  wsDropped: Counter<"ws">;
  wsLag: Histogram<"ws">;
}

const cache = new WeakMap<Registry, VenueMetrics>();

export function venueMetrics(registry: Registry = new Registry()): VenueMetrics {
  const hit = cache.get(registry);
  if (hit) return hit;
  const registers = [registry];
  const m: VenueMetrics = {
    httpDuration: new Histogram({
      name: "astra_http_request_duration_seconds",
      help: "Venue HTTP request latency",
      labelNames: ["service", "route", "status"],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.15, 0.25, 0.5, 1, 2.5, 5],
      registers,
    }),
    httpQueueWait: new Histogram({
      name: "astra_http_queue_wait_seconds",
      help: "Time a venue request waited for a free connection",
      labelNames: ["service"],
      buckets: [0.0005, 0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.5, 1],
      registers,
    }),
    rateLimitWouldReject: new Counter({
      name: "astra_rate_limit_would_reject_total",
      help: "Requests the venue flagged with Poly-RateLimit-Warning",
      labelNames: ["service", "route"],
      registers,
    }),
    wsConnected: new Gauge({
      name: "astra_ws_connected",
      help: "Open WebSocket connections under the name (a name may be shared: every account's user socket is `user`)",
      labelNames: ["ws"],
      registers,
    }),
    wsReconnects: new Counter({
      name: "astra_ws_reconnects_total",
      help: "WebSocket reconnects",
      labelNames: ["ws"],
      registers,
    }),
    wsMessages: new Counter({
      name: "astra_ws_messages_total",
      help: "WebSocket messages received",
      labelNames: ["ws"],
      registers,
    }),
    wsDropped: new Counter({
      name: "astra_ws_events_dropped_total",
      help: "WebSocket events dropped because they failed strict parsing",
      labelNames: ["ws"],
      registers,
    }),
    wsLag: new Histogram({
      name: "astra_ws_lag_seconds",
      help: "Local receive time minus the venue timestamp",
      labelNames: ["ws"],
      buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      registers,
    }),
  };
  cache.set(registry, m);
  return m;
}
