/**
 * Live snapshots: the engine keeps its in-memory state ahead of Postgres (the persister batches), so it
 * publishes the fast-moving values to Redis and the api overlays them on the DB rows of GET responses.
 *
 * - `astra:live:bot:<id>`     hash `{ ts, metrics }` — `BotMetrics` JSON, ≤ 4 writes / s per bot.
 * - `astra:live:account:<id>` hash `{ ts, effective, readAt, bots }` — `AccountCash`.
 * - `astra:live:prices`       hash `tokenId → "<mark Dec>|<ts>"` — mark prices.
 *
 * Bot / account keys expire `LIVE_TTL_MS` after the last write; price fields carry their own timestamp. A snapshot
 * older than `LIVE_TTL_MS` (engine stopped / crashed) is ignored and the api falls back to the DB values.
 *
 * A price's timestamp is the time the engine last vouched for it, not the time it changed: the mark stays the
 * previous one until the book or a trade moves it, so a held token's field is re-stamped by the periodic
 * refresh. When no bot holds the token any more the engine stops tracking it (`dropPrice`) and the field is
 * deleted (no forgotten mark keeps looking fresh, and the hash stays bounded by the held tokens).
 */
import { BotMetricsSchema, toDec, tryParseDec, type BotMetrics } from "@astra/shared";
import type { Redis } from "ioredis";
import { KEYS } from "./keys.js";

export const LIVE_TTL_MS = 15_000;
/** Min interval between two writes of one key (≤ 4 / s). */
const LIVE_MIN_INTERVAL_MS = 250;

export interface LiveBot {
  ts: number;
  metrics: BotMetrics;
}

/** Both sides of an account's balance as the engine sees them. */
export interface AccountCash {
  /** Venue cash corrected by the fills it does not contain yet (DEC-027). */
  effective: bigint;
  /** When the reading of the venue cash started, epoch ms. */
  readAt: number;
  /** Σ cash of the account's non-archived bots. */
  bots: bigint;
}

const fresh = (ts: number, now: number) => Number.isFinite(ts) && now - ts <= LIVE_TTL_MS;

/* ---------------------------------------------------------------- api side */

export async function readLiveBots(
  redis: Redis,
  ids: readonly string[],
  now = Date.now(),
): Promise<Map<string, LiveBot>> {
  const out = new Map<string, LiveBot>();
  if (ids.length === 0) return out;
  const pipe = redis.pipeline();
  for (const id of ids) pipe.hmget(KEYS.liveBot(id), "ts", "metrics");
  const res = (await pipe.exec()) ?? [];
  ids.forEach((id, i) => {
    const [err, v] = res[i] ?? [];
    if (err || !Array.isArray(v)) return;
    const [ts, metrics] = v as (string | null)[];
    if (!ts || !metrics || !fresh(Number(ts), now)) return;
    try {
      const parsed = BotMetricsSchema.safeParse(JSON.parse(metrics));
      if (parsed.success) out.set(id, { ts: Number(ts), metrics: parsed.data });
    } catch {
      // A malformed snapshot is ignored: the DB values are served.
    }
  });
  return out;
}

export async function readLiveAccounts(
  redis: Redis,
  ids: readonly string[],
  now = Date.now(),
): Promise<Map<string, AccountCash>> {
  const out = new Map<string, AccountCash>();
  if (ids.length === 0) return out;
  const pipe = redis.pipeline();
  for (const id of ids) pipe.hmget(KEYS.liveAccount(id), "ts", "effective", "readAt", "bots");
  const res = (await pipe.exec()) ?? [];
  ids.forEach((id, i) => {
    const [err, v] = res[i] ?? [];
    if (err || !Array.isArray(v)) return;
    const [ts, cash, readAt, sum] = v as (string | null)[];
    const effective = cash ? tryParseDec(cash) : null;
    const bots = sum ? tryParseDec(sum) : null;
    if (!ts || !readAt || effective === null || bots === null || !fresh(Number(ts), now)) return;
    out.set(id, { effective, readAt: Number(readAt), bots });
  });
  return out;
}

/** Fresh mark prices of `tokenIds` (micros). */
export async function readLivePrices(
  redis: Redis,
  tokenIds: readonly string[],
  now = Date.now(),
): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>();
  const ids = [...new Set(tokenIds)];
  if (ids.length === 0) return out;
  const vals = await redis.hmget(KEYS.livePrices, ...ids);
  ids.forEach((id, i) => {
    const raw = vals[i];
    if (!raw) return;
    const sep = raw.indexOf("|");
    if (sep < 0 || !fresh(Number(raw.slice(sep + 1)), now)) return;
    const mark = tryParseDec(raw.slice(0, sep));
    if (mark !== null) out.set(id, mark);
  });
  return out;
}

/* ---------------------------------------------------------------- engine side */

/** The subset of ioredis the writer uses (a fake in tests). */
export interface LiveRedis {
  pipeline(): {
    hset(key: string, data: Record<string, string>): unknown;
    hdel(key: string, ...fields: string[]): unknown;
    pexpire(key: string, ms: number): unknown;
    exec(): Promise<unknown>;
  };
}

/**
 * Coalescing writer: `bot` / `account` / `price` only mark values dirty; one pipeline every
 * `LIVE_MIN_INTERVAL_MS` writes the latest value of each dirty key. Every live key is also re-written at least
 * every `LIVE_TTL_MS / 3` so it does not expire while the engine runs. Never awaited on the hot path.
 */
export class LiveSnapshotWriter {
  private readonly bots = new Map<string, BotMetrics>();
  private readonly accounts = new Map<string, AccountCash>();
  private readonly prices = new Map<string, bigint>();
  private readonly lastBots = new Map<string, BotMetrics>();
  private readonly lastAccounts = new Map<string, AccountCash>();
  private readonly lastPrices = new Map<string, bigint>();
  /** Price fields to delete in the next write. */
  private readonly droppedPrices = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private lastRefresh = 0;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly redis: LiveRedis,
    private readonly now: () => number = Date.now,
    private readonly onError: (err: unknown) => void = () => {},
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), LIVE_MIN_INTERVAL_MS);
    this.timer.unref?.();
  }

  bot(id: string, metrics: BotMetrics): void {
    this.bots.set(id, metrics);
  }

  account(id: string, cash: AccountCash): void {
    this.accounts.set(id, cash);
  }

  price(tokenId: string, mark: bigint): void {
    this.droppedPrices.delete(tokenId);
    if (this.lastPrices.get(tokenId) !== mark || this.prices.has(tokenId)) this.prices.set(tokenId, mark);
  }

  /** Stop tracking a token (no bot holds it): its field is deleted in the next write. */
  dropPrice(tokenId: string): void {
    this.prices.delete(tokenId);
    if (this.lastPrices.delete(tokenId)) this.droppedPrices.add(tokenId);
  }

  /** Forget a bot (deleted / archived): its key expires on its own. */
  dropBot(id: string): void {
    this.bots.delete(id);
    this.lastBots.delete(id);
  }

  dropAccount(id: string): void {
    this.accounts.delete(id);
    this.lastAccounts.delete(id);
  }

  /** Writes what is pending; a call during a write waits for it and then writes what came in since. */
  async flush(): Promise<void> {
    while (this.inFlight) await this.inFlight;
    const run = this.write();
    this.inFlight = run;
    try {
      await run;
    } finally {
      if (this.inFlight === run) this.inFlight = null;
    }
  }

  private async write(): Promise<void> {
    const now = this.now();
    if (now - this.lastRefresh >= LIVE_TTL_MS / 3) {
      // Periodic refresh: re-send every known value so the keys outlive their TTL while the engine runs.
      this.lastRefresh = now;
      for (const [k, v] of this.lastBots) if (!this.bots.has(k)) this.bots.set(k, v);
      for (const [k, v] of this.lastAccounts) if (!this.accounts.has(k)) this.accounts.set(k, v);
      for (const [k, v] of this.lastPrices) if (!this.prices.has(k)) this.prices.set(k, v);
    }
    if (this.bots.size === 0 && this.accounts.size === 0 && this.prices.size === 0 && this.droppedPrices.size === 0)
      return;
    const pipe = this.redis.pipeline();
    const ts = String(now);
    for (const [id, m] of this.bots) {
      const key = KEYS.liveBot(id);
      pipe.hset(key, { ts, metrics: JSON.stringify(m) });
      pipe.pexpire(key, LIVE_TTL_MS);
      this.lastBots.set(id, m);
    }
    for (const [id, cash] of this.accounts) {
      const key = KEYS.liveAccount(id);
      pipe.hset(key, { ts, effective: toDec(cash.effective), readAt: String(cash.readAt), bots: toDec(cash.bots) });
      pipe.pexpire(key, LIVE_TTL_MS);
      this.lastAccounts.set(id, cash);
    }
    if (this.prices.size > 0) {
      const data: Record<string, string> = {};
      for (const [token, mark] of this.prices) {
        data[token] = `${toDec(mark)}|${ts}`;
        this.lastPrices.set(token, mark);
      }
      pipe.hset(KEYS.livePrices, data);
    }
    if (this.droppedPrices.size > 0) pipe.hdel(KEYS.livePrices, ...this.droppedPrices);
    this.droppedPrices.clear();
    this.bots.clear();
    this.accounts.clear();
    this.prices.clear();
    try {
      await pipe.exec();
    } catch (err) {
      this.onError(err);
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.flush();
  }
}
