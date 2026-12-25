import { createServer, type Server } from "node:http";
import { PerformanceObserver, monitorEventLoopDelay } from "node:perf_hooks";
import { Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";

export function createRegistry(proc: "api" | "engine"): Registry {
  const registry = new Registry();
  registry.setDefaultLabels({ proc });
  collectDefaultMetrics({ register: registry });
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  new Gauge({
    name: "astra_event_loop_delay_seconds",
    help: "Event loop delay p99 since the previous scrape",
    registers: [registry],
    collect() {
      this.set(h.percentile(99) / 1e9);
      h.reset();
    },
  });
  // GC pauses of the main thread; the workers' own heaps are not observed here.
  const gc = new Histogram({
    name: "astra_gc_pause_seconds",
    help: "Garbage collection pauses of the main thread",
    buckets: [1e-4, 5e-4, 1e-3, 2e-3, 5e-3, 1e-2, 2.5e-2, 5e-2, 0.1, 0.25],
    registers: [registry],
  });
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) gc.observe(e.duration / 1000);
  }).observe({ entryTypes: ["gc"] });
  return registry;
}

/**
 * Tiny internal HTTP server (not Nest) for `/metrics` and `/healthz`. Bound to the internal
 * docker network only; Caddy never proxies it.
 */
export function startMetricsServer(opts: {
  host: string;
  port: number;
  registry: Registry;
  health?: () => { ok: boolean; details?: Record<string, unknown> };
}): Promise<Server> {
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (req.method !== "GET") {
      res.writeHead(405).end();
      return;
    }
    if (path === "/metrics") {
      opts.registry
        .metrics()
        .then((body) => {
          res.writeHead(200, { "content-type": opts.registry.contentType }).end(body);
        })
        .catch(() => res.writeHead(500).end());
      return;
    }
    if (path === "/healthz") {
      const h = opts.health?.() ?? { ok: true };
      res
        .writeHead(h.ok ? 200 : 503, { "content-type": "application/json" })
        .end(JSON.stringify({ status: h.ok ? "ok" : "fail", ...h.details }));
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}
