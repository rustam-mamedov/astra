/**
 * Diagnostics of the measured window (printed, not gated): where the engine thread's time goes and how loaded the
 * host is — GC pauses of the engine thread, the CPU of this process, and on Linux (`/proc`) of each of its threads and
 * of the whole host. Run A and run B print the same line, so a regression of the event loop in run B can be told
 * apart: GC (allocation), the engine thread's own work, or cores taken by other threads. `BENCH_CPU_PROF=<dir>`: also a CPU profile of the engine thread over the
 * window (100 µs sampling, `<dir>/<label>.cpuprofile`) — it slows the thread down, so not for a gated run.
 * `BENCH_HEAP_PROF=<dir>`: a sampling heap profile of the window (`<dir>/<label>.heapprofile`, the allocations still
 * alive at its end — what the scavenges copy).
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { resolve } from "node:path";
import { PerformanceObserver, performance } from "node:perf_hooks";

const TICK = 100; // USER_HZ of /proc on Linux

interface ProcSnapshot {
  host: { busy: number; total: number } | null;
  threads: Map<string, { name: string; ticks: number }>;
}

function procSnapshot(): ProcSnapshot {
  let host: ProcSnapshot["host"] = null;
  const threads = new Map<string, { name: string; ticks: number }>();
  try {
    const cpu = readFileSync("/proc/stat", "utf8").split("\n")[0]!.trim().split(/\s+/).slice(1).map(Number);
    const idle = (cpu[3] ?? 0) + (cpu[4] ?? 0);
    const total = cpu.slice(0, 8).reduce((a, b) => a + b, 0);
    host = { busy: total - idle, total };
    for (const tid of readdirSync("/proc/self/task")) {
      try {
        const stat = readFileSync(`/proc/self/task/${tid}/stat`, "utf8");
        const name = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
        const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        threads.set(tid, { name, ticks: Number(rest[11]) + Number(rest[12]) });
      } catch {
        // the thread exited
      }
    }
  } catch {
    // not Linux
  }
  return { host, threads };
}

export class WindowDiag {
  private gc: number[] = [];
  private readonly obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) this.gc.push(e.duration);
  });
  private cpu0: NodeJS.CpuUsage | null = null;
  private proc0: ProcSnapshot | null = null;
  private t0 = 0;
  private session: Session | null = null;
  private heap: Session | null = null;

  async start(): Promise<void> {
    const dir = process.env.BENCH_CPU_PROF;
    if (dir) {
      this.session = new Session();
      this.session.connect();
      await this.session.post("Profiler.enable");
      await this.session.post("Profiler.setSamplingInterval", { interval: 100 });
      await this.session.post("Profiler.start");
    }
    const heapDir = process.env.BENCH_HEAP_PROF;
    if (heapDir) {
      this.heap = new Session();
      this.heap.connect();
      await this.heap.post("HeapProfiler.enable");
      await this.heap.post("HeapProfiler.startSampling", { samplingInterval: 16384 });
    }
    this.gc = [];
    this.obs.observe({ entryTypes: ["gc"] });
    this.cpu0 = process.cpuUsage();
    this.proc0 = procSnapshot();
    this.t0 = performance.now();
  }

  /** One line: engine-thread GC, process and host CPU, the busiest threads. */
  async stop(label: string): Promise<string> {
    this.obs.disconnect();
    let profiled = "";
    if (this.session) {
      const { profile } = await this.session.post("Profiler.stop");
      this.session.disconnect();
      this.session = null;
      const dir = process.env.BENCH_CPU_PROF!;
      mkdirSync(dir, { recursive: true });
      const file = resolve(dir, `${label}.cpuprofile`);
      writeFileSync(file, JSON.stringify(profile));
      profiled = `; CPU profile ${file}`;
    }
    if (this.heap) {
      const { profile } = await this.heap.post("HeapProfiler.stopSampling");
      this.heap.disconnect();
      this.heap = null;
      const dir = process.env.BENCH_HEAP_PROF!;
      mkdirSync(dir, { recursive: true });
      const file = resolve(dir, `${label}.heapprofile`);
      writeFileSync(file, JSON.stringify(profile));
      profiled += `; heap profile ${file}`;
    }
    const s = (performance.now() - this.t0) / 1000;
    const cpu = process.cpuUsage(this.cpu0!);
    const p1 = procSnapshot();
    const gc = [...this.gc].sort((a, b) => a - b);
    const q = (p: number) => (gc.length ? gc[Math.min(gc.length - 1, Math.floor((p / 100) * gc.length))]! : 0);
    const sum = gc.reduce((a, b) => a + b, 0);
    const parts = [
      `GC ${gc.length} pauses, ${sum.toFixed(0)} ms (${((sum / (s * 1000)) * 100).toFixed(2)}%), p50 ${q(50).toFixed(2)} / p99 ${q(99).toFixed(2)} / max ${(gc.at(-1) ?? 0).toFixed(2)} ms`,
      `process CPU ${((cpu.user + cpu.system) / 1e6 / s).toFixed(2)} cores`,
    ];
    const h0 = this.proc0!.host;
    if (h0 && p1.host)
      parts.push(`host busy ${(((p1.host.busy - h0.busy) / Math.max(1, p1.host.total - h0.total)) * 100).toFixed(1)}%`);
    if (p1.threads.size) {
      const rows: [string, number][] = [];
      for (const [tid, t] of p1.threads) {
        const d = t.ticks - (this.proc0!.threads.get(tid)?.ticks ?? 0);
        if (d > 0) rows.push([`${Number(tid) === process.pid ? "ENGINE " : ""}${t.name}#${tid}`, d]);
      }
      const top = rows.sort((a, b) => b[1] - a[1]).slice(0, 12);
      parts.push(`threads (cores): ${top.map(([n, d]) => `${n} ${(d / TICK / s).toFixed(2)}`).join(", ")}`);
    }
    return parts.join("; ") + profiled;
  }
}
