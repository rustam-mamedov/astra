/** A `TradingCore` with fake ports and account `a1` (API key `k`) for the bot-layer unit tests. */
import { defaultParams, type StrategyManifest } from "@astra/shared";
import type { EngineCommand } from "../../../bus/envelope.js";
import { manifest as MM } from "../../../strategies/spread-market-maker/1.0.0/index.js";
import { Scheduler } from "../../core/clock.js";
import type { PaperLane } from "../../core/paper-lane.js";
import type { LocationState } from "../../location-check.js";
import type { NotificationInput } from "../../notifier.js";
import type {
  AccountRateLimiter,
  BookListener,
  CancelOutcome,
  ExecutionPool,
  FeedHub,
  GroupOutcome,
  MarketCatalog,
  MarketDataHub,
  PersistRecord,
  RateRequest,
  SubmitCallbacks,
  SubmitIntent,
} from "../../ports.js";
import { M, NOW, bot, market } from "../../risk/__fixtures__/state.js";
import type { BookView, StrategyDefinition, StrategyInstance } from "../../strategy-sdk/types.js";
import { BotCommands } from "../commands.js";
import { TradingCore, type CoreDeps } from "../core.js";

export const MANIFEST: StrategyManifest = {
  ...MM,
  id: "s",
  markets: [{ id: "m1", kind: "market", title: "Test market", category: "Crypto", endDate: "2030-01-01T00:00:00.000Z", outcomes: ["Up", "Down"] }],
};
export const PARAMS = defaultParams(MANIFEST.params);

class FakePool {
  submits: SubmitIntent[][] = [];
  cancels: string[][] = [];
  setAccount() {}
  removeAccount() {}
  submit(intents: readonly SubmitIntent[], _cb: SubmitCallbacks) {
    this.submits.push([...intents]);
  }
  cancel(_a: string, _b: string, ids: readonly string[], _cb: (o: CancelOutcome) => void) {
    this.cancels.push([...ids]);
  }
  resend() {}
  prepare() {}
  submitPrepared() {
    return false;
  }
  onWorkerLost() {}
  inFlight() {
    return 0;
  }
  async close() {}
}

class FakeLimiter implements AccountRateLimiter {
  request(r: RateRequest) {
    r.run();
  }
  tryAcquire() {
    return true;
  }
  observe() {}
  retryAfter() {}
  removeBot() {}
  queued() {
    return 0;
  }
  stop() {}
}

export function bookOf(tokenId: string, bid: bigint | null): BookView {
  return {
    tokenId,
    bestBid: bid,
    bestAsk: null,
    mid: null,
    spread: null,
    lastTrade: null,
    updatedAt: NOW,
    tickSize: 10_000n,
    minOrderSize: 5n * M,
    levels: () => [],
  } as unknown as BookView;
}

export function setup(o: { outcome?: GroupOutcome; account?: boolean; location?: LocationState; paperLane?: PaperLane; offered?: (id: string) => boolean; limiter?: (now: () => number, scheduler: Scheduler) => AccountRateLimiter } = {}) {
  const clock = { t: NOW, ns: 1_000_000_000n };
  /** UI events the core published. */
  const ui: { channel: string; event: { type: string; upsert?: { id: string; currentPrice?: string }[] } }[] = [];
  const scheduler = new Scheduler({ now: () => clock.t, mono: () => clock.ns });
  const records: { rec: PersistRecord; group: string | undefined }[] = [];
  const outcomes = new Map<string, GroupOutcome>();
  /** `hold`: commits wait for it, so a test can act between the write and its acknowledgement. */
  const persistState = { outcome: o.outcome ?? ("committed" as GroupOutcome), hold: null as Promise<void> | null };
  const notes: NotificationInput[] = [];
  const retained = new Map<string, number>();
  const marks = new Map<string, bigint>();
  const books = new Map<string, BookView>();
  const listeners: BookListener[] = [];
  const m = market();
  const hub: MarketDataHub = {
    addListener: (l) => void listeners.push(l),
    retain: (ts) => ts.forEach((t) => retained.set(t, (retained.get(t) ?? 0) + 1)),
    release: (ts) => ts.forEach((t) => retained.set(t, (retained.get(t) ?? 0) - 1)),
    book: (t) => books.get(t),
    mark: (t) => marks.get(t) ?? null,
    isStale: () => false,
    fetchBook: async () => {
      throw new Error("no");
    },
    start: () => {},
    stop: async () => {},
  };
  const feeds: FeedHub = { addListener: () => {}, retain: () => {}, release: () => {}, get: () => undefined, start: () => {}, stop: async () => {} };
  const catalog: MarketCatalog = {
    get: (id) => (id === m.id ? m : undefined),
    byToken: (t) => (m.tokens.some((x) => x.tokenId === t) ? m : undefined),
    ensure: async () => m,
    currentOfSeries: async () => m,
  };
  const pool = new FakePool();
  const instances: StrategyInstance[] = [];
  const def = {
    manifest: MANIFEST,
    create: () => {
      const i: StrategyInstance = {};
      instances.push(i);
      return i;
    },
  } as unknown as StrategyDefinition<Record<string, unknown>>;
  let ids = 0;
  const syncs: string[] = [];
  const deps: CoreDeps = {
    scheduler,
    now: () => clock.t,
    mono: () => clock.ns,
    newId: () => `id${++ids}`,
    persist: {
      enqueue: (rec, group) => void records.push({ rec, group }),
      waitGroup: async (g) => {
        if (persistState.hold) await persistState.hold;
        return outcomes.get(g) ?? persistState.outcome;
      },
      criticalBacklog: () => 0,
      flush: async () => {},
      close: async () => {},
    },
    sink: { publish: async (channel, event) => void ui.push({ channel, event }) },
    live: null,
    hub,
    feeds,
    catalog,
    pool: pool as unknown as ExecutionPool,
    venue: { order: async () => null },
    createLimiter: () => o.limiter?.(() => clock.t, scheduler) ?? new FakeLimiter(),
    notify: async (n) => void notes.push(n),
    location: () => o.location ?? "allowed",
    timezone: () => "UTC",
    log: { info: () => {}, warn: () => {}, error: () => {} } as never,
    requestSync: (id) => void syncs.push(id),
    strategy: (id, v) => (id === "s" && v === MANIFEST.version ? def : undefined),
    manifest: (id) => (id === "s" ? MANIFEST : undefined),
    ...(o.paperLane ? { paperLane: o.paperLane } : {}),
    ...(o.offered ? { offered: o.offered } : {}),
  };
  const core = new TradingCore(deps);
  core.seedAccount({ id: "a1", status: "connected", statusMessage: null, realCash: 1_000n * M });
  if (o.account !== false) {
    core.opened("a1", { accountId: "a1", walletAddress: "0x1", signerAddress: "0x2", apiKey: "k" } as never, {
      privateKey: "0x" + "11".repeat(32),
      walletAddress: "0x1",
      signerAddress: "0x2",
      clobCreds: {},
    } as never);
  }
  const cmds = new BotCommands(core);
  const h = cmds.handlers();
  let cid = 0;
  const run = <T extends keyof typeof h>(type: T, payload: unknown): Promise<unknown> =>
    (h[type] as (c: EngineCommand) => Promise<unknown>)({ id: `c${++cid}`, type, payload } as unknown as EngineCommand);
  const logs = () =>
    records.filter((r) => r.rec.kind === "log").map((r) => (r.rec as unknown as { row: { message: string } }).row.message);
  const kinds = (k: PersistRecord["kind"]) => records.filter((r) => r.rec.kind === k).map((r) => r.rec);
  const advance = async (ms: number, step = 100) => {
    for (let t = 0; t < ms; t += step) {
      clock.t += step;
      clock.ns += BigInt(step) * 1_000_000n;
      scheduler.runDue();
      for (let i = 0; i < 5; i++) await Promise.resolve();
    }
  };
  const addBot = (over: Parameters<typeof bot>[0] = {}) => {
    const rt = core.addBot(bot({ strategyId: "s", strategyVersion: MANIFEST.version, params: PARAMS, ...over }));
    return rt;
  };
  return { ui, clock, scheduler, core, cmds, run, records, outcomes, persistState, notes, retained, marks, books, listeners, pool, instances, logs, kinds, advance, addBot, m, syncs };
}
