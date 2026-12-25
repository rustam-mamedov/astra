import { closeSync, mkdirSync, openSync, readdirSync, writeSync } from "node:fs";
import { readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Hex } from "../../venues/types.js";

/**
 * Order journal. Each execution worker appends one NDJSON line per order it sends to its own segment
 * `${JOURNAL_DIR}/worker-<n>/<seq>-<startMs>.ndjson`, synchronously (`writeSync` on an `O_APPEND` fd) **before** the
 * HTTP request. The line carries everything needed to attribute a fill to its bot, to replay the order after a restart
 * and to send it again when its outcome is unknown.
 *
 * Durability: the line survives a crash of the process (it is in the OS page cache), not a power loss or a kernel panic
 * — there is no `fsync`, which would add a disk flush to every order. After such a loss the venue is still asked for
 * the open orders and trades of the account; only the link between an order and its bot can be missing.
 *
 * - Segments rotate every 10 000 lines or 10 minutes; the active one is always the highest `seq` of its dir.
 * - The janitor deletes a closed segment only once **every** order in it has an `orders` row with
 *   `exchange_order_id` (the injected `AckCheck`), at rotation and every minute.
 * - A line holds the signed `POST /order` item (signature included) without `owner` (the CLOB API key id,
 *   part of the L2 credentials): no key or credential is ever written. Resend re-adds the account's `owner`.
 */

export const JOURNAL_VERSION = 1;
const ROTATE_LINES = 10_000;
const ROTATE_AGE_MS = 10 * 60_000;
export const JANITOR_INTERVAL_MS = 60_000;
const SEGMENT_RE = /^(\d{10})-(\d+)\.ndjson$/;
const WORKER_DIR_RE = /^worker-(\d+)$/;

export interface JournalEntry {
  v: typeof JOURNAL_VERSION;
  clientOrderId: string;
  botId: string;
  accountId: string;
  orderHash: Hex;
  /** Wall-clock ms of the strategy decision. */
  intentTs: number;
  /** Order `timestamp` field (ms, venue clock). */
  signedTs: number;
  /** The venue the order was signed for; absent (older lines) = `live`. A resend goes to the same venue only. */
  venue?: "live" | "paper";
  /** The `POST /order` item (`orderPayload`) minus `owner`: `deferExec`, `order` with `signature`, `orderType`, `postOnly`. */
  body: Record<string, unknown>;
}

/** `(orderHashes) → the subset that has an `orders` row with `exchange_order_id`` (engine → Postgres). */
export type AckCheck = (orderHashes: string[]) => Promise<Set<string>>;

/** JSON with bigint as decimal strings (the journal never needs to read them back as bigint). */
export function journalLine(e: JournalEntry): string {
  return JSON.stringify(e, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)) + "\n";
}

/** A parsed line, or `null` for a torn / foreign one (the last line of a crashed writer may be partial). */
export function parseJournalLine(line: string): JournalEntry | null {
  if (line === "") return null;
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object") return null;
  const e = v as Partial<JournalEntry>;
  if (
    e.v !== JOURNAL_VERSION ||
    typeof e.clientOrderId !== "string" ||
    typeof e.orderHash !== "string" ||
    !e.body ||
    typeof e.body !== "object"
  ) {
    return null;
  }
  return e as JournalEntry;
}

export function workerDir(root: string, index: number): string {
  return join(root, `worker-${index}`);
}

function segmentName(seq: number, startMs: number): string {
  return `${String(seq).padStart(10, "0")}-${startMs}.ndjson`;
}

/** Segment file names of a dir, oldest first. */
function sortedSegments(names: readonly string[]): string[] {
  return names.filter((n) => SEGMENT_RE.test(n)).sort();
}

export interface JournalWriterOptions {
  /** This writer's dir (`workerDir(root, n)`); created if missing. */
  dir: string;
  rotateLines?: number;
  rotateAgeMs?: number;
  /** Entries kept in memory for `find()` (resend without a disk read). */
  recentCap?: number;
  now?: () => number;
  /** A segment was closed (rotation or `close()`), with the order hashes it holds. */
  onRotate?: (path: string, hashes: Set<string>) => void;
}

/**
 * Single-writer segment appender. Opening a segment is lazy (first append), so no empty files are left
 * behind; `O_EXCL` guarantees a segment is never shared with another writer.
 */
export class JournalWriter {
  readonly dir: string;
  private readonly rotateLines: number;
  private readonly rotateAgeMs: number;
  private readonly recentCap: number;
  private readonly now: () => number;
  private readonly onRotate: ((path: string, hashes: Set<string>) => void) | undefined;
  private seq: number;
  private fd: number | null = null;
  private path: string | null = null;
  private openedAt = 0;
  private lines = 0;
  private hashes = new Set<string>();
  private readonly recent = new Map<string, JournalEntry>();

  constructor(opts: JournalWriterOptions) {
    this.dir = opts.dir;
    this.rotateLines = opts.rotateLines ?? ROTATE_LINES;
    this.rotateAgeMs = opts.rotateAgeMs ?? ROTATE_AGE_MS;
    this.recentCap = opts.recentCap ?? 50_000;
    this.now = opts.now ?? Date.now;
    this.onRotate = opts.onRotate;
    mkdirSync(this.dir, { recursive: true });
    const last = sortedSegments(readdirSync(this.dir)).at(-1);
    this.seq = last === undefined ? 0 : Number(SEGMENT_RE.exec(last)![1]);
  }

  /** Path of the segment being written, `null` before the first append / after a rotation. */
  get activePath(): string | null {
    return this.path;
  }

  /**
   * Appends the entries with a single `writeSync` (one batch = one syscall, unless the kernel takes only a part). When it
   * returns every line is complete in the page cache; when it throws none of the orders may be sent, and the segment is
   * abandoned so that its torn tail cannot swallow the next entry.
   */
  append(entries: readonly JournalEntry[]): void {
    if (entries.length === 0) return;
    if (
      this.fd !== null &&
      (this.lines + entries.length > this.rotateLines || this.now() - this.openedAt >= this.rotateAgeMs)
    )
      this.rotate();
    if (this.fd === null) this.open();
    const chunk = Buffer.from(entries.map(journalLine).join(""));
    try {
      for (let written = 0; written < chunk.length;) written += writeSync(this.fd!, chunk, written);
    } catch (err) {
      this.rotate();
      throw err;
    }
    this.lines += entries.length;
    for (const e of entries) {
      this.hashes.add(e.orderHash.toLowerCase());
      if (this.recent.size >= this.recentCap) this.recent.delete(this.recent.keys().next().value!);
      this.recent.set(e.clientOrderId, e);
    }
  }

  /** In-memory lookup of a recently journaled order (`findEntry` reads the files). */
  find(clientOrderId: string): JournalEntry | undefined {
    return this.recent.get(clientOrderId);
  }

  /** Age-based rotation for an idle writer (the minute tick). */
  tick(): void {
    if (this.fd !== null && this.now() - this.openedAt >= this.rotateAgeMs) this.rotate();
  }

  rotate(): void {
    if (this.fd === null) return;
    closeSync(this.fd);
    const path = this.path!;
    const hashes = this.hashes;
    this.fd = null;
    this.path = null;
    this.lines = 0;
    this.hashes = new Set();
    this.onRotate?.(path, hashes);
  }

  close(): void {
    this.rotate();
  }

  private open(): void {
    for (;;) {
      this.seq++;
      const startMs = this.now();
      const path = join(this.dir, segmentName(this.seq, startMs));
      try {
        this.fd = openSync(path, "ax");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw err;
      }
      this.path = path;
      this.openedAt = startMs;
      return;
    }
  }

  toJSON(): { dir: string } {
    return { dir: this.dir };
  }
}

/* ---------------------------------------------------------------- readers (async, off the hot path) */

/** Entries of one segment; torn lines are skipped. */
async function readSegment(path: string): Promise<JournalEntry[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: JournalEntry[] = [];
  for (const line of text.split("\n")) {
    const e = parseJournalLine(line);
    if (e) out.push(e);
  }
  return out;
}

async function listSegments(dir: string): Promise<string[]> {
  try {
    return sortedSegments(await readdir(dir)).map((n) => join(dir, n));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

async function listWorkerDirs(root: string): Promise<{ index: number; dir: string }[]> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return names
    .map((n) => ({ m: WORKER_DIR_RE.exec(n), n }))
    .filter((x) => x.m !== null)
    .map((x) => ({ index: Number(x.m![1]), dir: join(root, x.n) }))
    .sort((a, b) => a.index - b.index);
}

/**
 * Crash recovery: the entries of the last `segments` segments of a worker's dir. A crashed
 * worker wrote only to its active (= last) segment; the one before covers a rotation in between.
 */
export async function readTail(dir: string, segments = 2): Promise<JournalEntry[]> {
  const out: JournalEntry[] = [];
  for (const path of (await listSegments(dir)).slice(-segments)) out.push(...(await readSegment(path)));
  return out;
}

/** Newest entry of `clientOrderId` across all worker dirs (resend when the in-memory index missed). */
export async function findEntry(root: string, clientOrderId: string): Promise<JournalEntry | null> {
  const needle = `"clientOrderId":${JSON.stringify(clientOrderId)}`;
  const segments: string[] = [];
  for (const { dir } of await listWorkerDirs(root)) segments.push(...(await listSegments(dir)));
  // Newest first: the seq / start-ms prefix orders segments within a dir; across dirs the start ms decides.
  segments.sort((a, b) => startMsOf(b) - startMsOf(a));
  for (const path of segments) {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch {
      continue;
    }
    if (!text.includes(needle)) continue;
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]!.includes(needle)) continue;
      const e = parseJournalLine(lines[i]!);
      if (e && e.clientOrderId === clientOrderId) return e;
    }
  }
  return null;
}

function startMsOf(path: string): number {
  const m = SEGMENT_RE.exec(path.slice(path.lastIndexOf("/") + 1));
  return m ? Number(m[2]) : 0;
}

/** The journal root of the paper workers (`worker-<n>` below it; the live janitors never see it). */
export const paperJournalRoot = (root: string): string => join(root, "paper");

/**
 * Every entry under `root` — the live workers' dirs, then the paper workers' (`paperJournalRoot`) — dir by dir, oldest
 * segment first (the replay after a restart).
 */
export async function* readJournal(root: string): AsyncGenerator<JournalEntry> {
  for (const r of [root, paperJournalRoot(root)]) {
    for (const { dir } of await listWorkerDirs(r)) {
      for (const path of await listSegments(dir)) yield* await readSegment(path);
    }
  }
}

/* ---------------------------------------------------------------- janitor */

export interface JournalJanitorOptions {
  root: string;
  /** This worker's index and the pool size (orphan dirs `worker-m`, `m ≥ workers`, go to `m % workers`). */
  index: number;
  workers: number;
  check: AckCheck;
  /** The live writer: its active segment is never touched. */
  writer?: JournalWriter;
  onError?: (err: unknown) => void;
}

/**
 * Deletes fully acknowledged closed segments. Pending hashes are cached per segment (a closed segment of
 * this run is registered by `JournalWriter.onRotate`, older ones are read once), and only the ones not yet
 * acknowledged are asked again.
 */
export class JournalJanitor {
  private readonly pending = new Map<string, Set<string>>();
  private running: Promise<number> | null = null;

  constructor(private readonly opts: JournalJanitorOptions) {}

  /** A segment closed by the writer of this thread. */
  closed(path: string, hashes: Set<string>): void {
    this.pending.set(path, new Set(hashes));
  }

  /** One sweep; concurrent calls share it. Resolves with the number of deleted segments. */
  run(): Promise<number> {
    this.running ??= this.sweep().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async ownedDirs(): Promise<string[]> {
    const { root, index, workers } = this.opts;
    return (await listWorkerDirs(root))
      .filter((d) => d.index === index || (d.index >= workers && d.index % workers === index))
      .map((d) => d.dir);
  }

  private async sweep(): Promise<number> {
    let deleted = 0;
    try {
      for (const dir of await this.ownedDirs()) {
        for (const path of await listSegments(dir)) {
          // Checked per segment (after the awaits of the previous one): a segment that is not active now was
          // closed for good — a writer never reopens one.
          if (path === this.opts.writer?.activePath) continue;
          let hashes = this.pending.get(path);
          if (!hashes) {
            hashes = new Set((await readSegment(path)).map((e) => e.orderHash.toLowerCase()));
            this.pending.set(path, hashes);
          }
          if (hashes.size > 0) {
            const acked = await this.opts.check([...hashes]);
            for (const h of acked) hashes.delete(h.toLowerCase());
          }
          if (hashes.size === 0) {
            await unlink(path).catch((err: NodeJS.ErrnoException) => {
              if (err.code !== "ENOENT") throw err;
            });
            this.pending.delete(path);
            deleted++;
          }
        }
      }
    } catch (err) {
      this.opts.onError?.(err);
    }
    return deleted;
  }
}
