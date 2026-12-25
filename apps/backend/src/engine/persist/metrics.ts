import { Counter, Gauge, Histogram, Registry } from "prom-client";

/** Metrics of the persister. One set per registry. */
export interface PersisterMetrics {
  deadletter: Counter<"kind">;
  dropped: Counter<"kind">;
  flush: Histogram;
  batchRecords: Histogram;
  queue: Gauge;
  criticalQueue: Gauge;
  retries: Counter;
  workerRestarts: Counter;
  /** Read by the `queue` gauge at scrape time (the live `Persister` of this registry). */
  backlog: (() => { critical: number; droppable: number }) | null;
}

const cache = new WeakMap<Registry, PersisterMetrics>();

export function persisterMetrics(registry: Registry = new Registry()): PersisterMetrics {
  const hit = cache.get(registry);
  if (hit) return hit;
  const registers = [registry];
  const m: PersisterMetrics = {
    deadletter: new Counter({
      name: "astra_persister_deadletter_total",
      help: "Records Postgres refused deterministically, written to deadletter.ndjson",
      labelNames: ["kind"],
      registers,
    }),
    dropped: new Counter({
      name: "astra_persister_dropped_total",
      help: "Droppable records (DEBUG logs, 5 s equity points, activity) evicted from a full buffer",
      labelNames: ["kind"],
      registers,
    }),
    flush: new Histogram({
      name: "astra_persister_flush_seconds",
      help: "Io worker time from receiving a batch to its commit, retries included",
      buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 60],
      registers,
    }),
    batchRecords: new Histogram({
      name: "astra_persister_batch_records",
      help: "Records per persister batch",
      buckets: [1, 10, 50, 100, 250, 500, 1000, 2500, 5000],
      registers,
    }),
    queue: new Gauge({
      name: "astra_persister_queue_size",
      help: "Records not yet committed, critical and droppable (critical includes the batch in flight)",
      registers,
      collect() {
        const b = m.backlog?.();
        if (b) this.set(b.critical + b.droppable);
      },
    }),
    criticalQueue: new Gauge({
      name: "astra_persister_critical_queue_size",
      help: "Critical records not yet committed, the batch in flight included (BUYs are refused above 100k)",
      registers,
      collect() {
        const b = m.backlog?.();
        if (b) this.set(b.critical);
      },
    }),
    retries: new Counter({
      name: "astra_persister_retries_total",
      help: "Batch attempts that failed with a transient error",
      registers,
    }),
    workerRestarts: new Counter({
      name: "astra_persister_worker_restarts_total",
      help: "Io worker crashes (respawned)",
      registers,
    }),
    backlog: null,
  };
  cache.set(registry, m);
  return m;
}
