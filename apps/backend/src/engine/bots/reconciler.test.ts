import { afterEach, describe, expect, it } from "vitest";
import type { VenueOrder, VenuePosition, VenueTrade } from "../../venues/types.js";
import type { JournalEntry } from "../execution/journal.js";
import { M, NOW, order, position } from "../risk/__fixtures__/state.js";
import { setup } from "./__fixtures__/core.js";
import type { TradeRecord } from "./dto.js";
import {
  RECONCILE_RECENT_MS,
  RECONCILE_TRADES_LOOKBACK_MS,
  Reconciler,
  type ReconcileSummary,
  type StoredFill,
} from "./reconciler.js";

const HASH = "0x" + "aa".repeat(32);
const KEY = "k";

function venueOrder(over: Partial<VenueOrder> = {}): VenueOrder {
  return {
    id: HASH as never,
    status: "live",
    rawStatus: "LIVE",
    market: "0xm" as never,
    assetId: "t-up",
    side: "BUY",
    price: 500_000n,
    originalSize: 10n * M,
    sizeMatched: 0n,
    orderType: "GTC",
    owner: KEY,
    makerAddress: "0x1" as never,
    outcome: "Up",
    createdAt: NOW,
    expiration: 0,
    associateTrades: [],
    ...over,
  };
}

function venueTrade(over: Partial<VenueTrade> = {}): VenueTrade {
  return {
    id: "tr1",
    takerOrderId: HASH as never,
    market: "0xm" as never,
    assetId: "t-up",
    side: "BUY",
    size: 10n * M,
    price: 500_000n,
    priceRaw: "0.5",
    feeRateBps: 0,
    status: "MATCHED",
    matchTime: NOW,
    lastUpdate: NOW,
    outcome: "Up",
    owner: KEY,
    makerAddress: "0x1" as never,
    traderSide: "TAKER",
    makerOrders: [
      {
        orderId: "0xother" as never,
        owner: "someone",
        makerAddress: "0x9" as never,
        assetId: "t-up",
        matchedAmount: 10n * M,
        price: 500_000n,
        priceRaw: "0.5",
        side: "SELL",
        outcome: "Up",
        feeRateBps: 0,
      },
    ],
    transactionHash: null,
    bucketIndex: 0,
    ...over,
  } as VenueTrade;
}

function init() {
  const t = setup();
  const rt = t.addBot();
  const venue = {
    open: [] as VenueOrder[],
    byHash: new Map<string, VenueOrder>(),
    trades: [] as VenueTrade[],
    positions: [] as VenuePosition[],
    calls: [] as string[],
    gate: null as Promise<void> | null,
    /** Runs in `settle` (the paper lane's queued events). */
    settle: null as (() => void) | null,
  };
  const stored: StoredFill[] = [];
  /** The account's last persisted fill, and the `after` (ms) of each trades request. */
  const fills = { last: NOW, asked: [] as number[] };
  const pinoLogs: { level: string; msg: string }[] = [];
  const logger = Object.fromEntries(
    ["debug", "info", "warn", "error"].map((level) => [
      level,
      (_o: unknown, msg: string) => void pinoLogs.push({ level, msg }),
    ]),
  );
  const rec = new Reconciler({
    core: t.core,
    catalog: { ensure: async () => t.m, get: () => t.m },
    venue: {
      openOrders: async (a) => {
        venue.calls.push(`open:${a}`);
        if (venue.gate) await venue.gate;
        return venue.open;
      },
      order: async (_a, h) => venue.byHash.get(h) ?? null,
      trades: async (_a, after) => {
        fills.asked.push(after * 1_000);
        return venue.trades;
      },
      positions: async () => venue.positions,
    },
    store: {
      fillsSince: async (_a, notAfter = Infinity) => ({
        afterMs: Math.min(fills.last - RECONCILE_TRADES_LOOKBACK_MS, notAfter),
        fills: stored,
      }),
      positions: async () => [],
    },
    isOpen: () => true,
    openAccounts: () => ["a1"],
    settle: async () => venue.settle?.(),
    scheduler: t.scheduler,
    log: logger as never,
    intervalMs: 30_000,
  });
  const summaries = () =>
    t.kinds("reconciliation").map((r) => (r as unknown as { row: { summary: ReconcileSummary } }).row.summary);
  const botLogs = () =>
    t.kinds("log").map((r) => (r as unknown as { row: { level: string; category: string; message: string } }).row);
  /** A tracked, acked open order of the bot. */
  const live = (over: Parameters<typeof order>[0] = {}) => {
    const o = order({
      id: `c${rt.state.nextClientSeq}`,
      clientSeq: rt.state.nextClientSeq++,
      status: "reconciling",
      exchangeOrderId: HASH,
      submittedAt: NOW - 60_000,
      ...over,
    });
    t.core.router.restoreOrder(rt, o, venueOrder({ id: (o.exchangeOrderId ?? HASH) as never }));
    return o;
  };
  current = t;
  return { ...t, rt, venue, stored, fills, pinoLogs, rec, summaries, botLogs, live };
}

let current: ReturnType<typeof setup> | null = null;
afterEach(() => {
  current?.scheduler.stop();
  current = null;
});

describe("Reconciler", () => {
  it("restores a journal orphan the venue knows, with its attribution (start-up)", async () => {
    const s = init();
    const entry: JournalEntry = {
      v: 1 as never,
      clientOrderId: "c-orphan",
      botId: "b1",
      accountId: "a1",
      orderHash: HASH.toUpperCase().replace("0X", "0x") as never,
      intentTs: NOW - 1000,
      signedTs: NOW - 900,
      body: { order: { salt: "12345", makerAmount: "5000000" }, orderType: "GTC", postOnly: true },
    };
    s.rec.setOrphans(new Map([[HASH, entry]]));
    s.venue.byHash.set(HASH, venueOrder());
    s.venue.open = [venueOrder()];
    await s.rec.startup();
    const o = s.core.router.order("c-orphan")!;
    expect(o).toMatchObject({
      status: "open",
      botId: "b1",
      exchangeOrderId: HASH,
      salt: 12345,
      postOnly: true,
      size: 10n * M,
      submittedAt: NOW - 900,
    });
    expect(s.rt.state.reservedCash).toBe(5n * M);
    expect(s.summaries()[0]).toMatchObject({
      trigger: "startup",
      restored: 1,
      venueOpenOrders: 1,
      unattributedOrders: [],
    });
    // Start-up discrepancies are not logged to the bots (the restart log says it).
    expect(s.botLogs().filter((l) => l.category === "SYSTEM")).toEqual([]);
  });

  it("reports an open order of our key without attribution once, never cancels it; foreign orders are ignored", async () => {
    const s = init();
    s.rec.start();
    s.venue.open = [venueOrder(), venueOrder({ id: "0xforeign" as never, owner: "web-ui" })];
    await s.rec.run("a1", "periodic");
    await s.rec.run("a1", "periodic");
    expect(s.notes.map((n) => n.title)).toEqual(["Unattributed Astra order"]);
    expect(s.notes[0]).toMatchObject({ severity: "error", dedupeKey: `reconcile-order:${HASH}`, link: "/accounts/a1" });
    expect(s.pool.cancels).toEqual([]);
    expect(s.summaries().map((x) => x.unattributedOrders)).toEqual([[HASH], [HASH]]);
    // Pino, the bots and the notifications hear about it once; every run's summary still lists it.
    expect(s.pinoLogs.filter((l) => l.level === "error")).toHaveLength(1);
    expect(s.botLogs().map((l) => l.message)).toEqual(["Reconciled with the exchange: 1 unattributed order(s)"]);
  });

  it("an order signed but still queued in the paper lane when the venue lists it is not unattributed", async () => {
    const s = init();
    s.rec.start();
    s.venue.open = [venueOrder()];
    let tracked: ReturnType<typeof s.live> | null = null;
    s.venue.settle = () => void (tracked ??= s.live());
    await s.rec.run("a1", "periodic");
    expect(tracked).not.toBeNull();
    expect(s.summaries()[0]).toMatchObject({ venueOpenOrders: 1, unattributedOrders: [] });
    expect(s.notes).toEqual([]);
  });

  it("books a missed fill from GET /trades exactly once", async () => {
    const s = init();
    s.live();
    s.venue.open = [venueOrder({ sizeMatched: 10n * M, status: "matched" })];
    s.venue.trades = [venueTrade()];
    await s.rec.run("a1", "periodic");
    expect(s.rt.state.positions.get("t-up")!.shares).toBe(10n * M);
    expect(s.summaries()[0]).toMatchObject({ tradesSeen: 1, fillsBooked: 1, positionsUnconfirmed: 1 });
    expect(s.botLogs().at(-1)).toMatchObject({
      level: "INFO",
      category: "SYSTEM",
      message: "Reconciled with the exchange: 1 missed fill booked",
    });

    await s.rec.run("a1", "periodic");
    expect(s.rt.state.positions.get("t-up")!.shares).toBe(10n * M);
    expect(s.summaries()[1]).toMatchObject({ tradesSeen: 1, fillsBooked: 0 });
    expect(s.kinds("trade")).toHaveLength(1);
    // The Data API lagging the fill (two runs) is the only thing reported.
    expect(s.botLogs().at(-1)!.message).toBe("Reconciled with the exchange: 1 position mismatch(es)");
  });

  it("does not re-book a persisted fill after a restart (seeded before the replay)", async () => {
    const s = init();
    s.live();
    s.stored.push({
      tradeId: "tr1",
      exchangeOrderId: HASH,
      rec: { settlementStatus: "confirmed", botId: "b1" } as TradeRecord,
    });
    await s.rec.prime(["a1"]);
    s.venue.open = [venueOrder()];
    s.venue.trades = [venueTrade()];
    await s.rec.run("a1", "startup");
    expect(s.rt.state.positions.size).toBe(0);
    expect(s.kinds("trade")).toHaveLength(0);
    expect(s.summaries()[0]).toMatchObject({ fillsBooked: 0 });
  });

  it("a fill persisted after a failed run does not hide the trades missed before it", async () => {
    const s = init();
    s.fills.last = NOW - 3_600_000;
    const from = s.fills.last - RECONCILE_TRADES_LOOKBACK_MS;
    await s.rec.prime(["a1"]);
    s.venue.gate = Promise.reject(new Error("HTTP 500"));
    s.venue.gate.catch(() => {});
    await s.rec.startup();
    expect(s.fills.asked).toEqual([]);

    // The user WS is up again and books a new fill before the next run.
    s.fills.last = NOW;
    s.venue.gate = null;
    await s.rec.run("a1", "periodic");
    expect(s.fills.asked).toEqual([from]);

    // That run checked everything up to its start: the next one looks back from there.
    await s.rec.run("a1", "periodic");
    expect(s.fills.asked[1]).toBe(NOW - RECONCILE_TRADES_LOOKBACK_MS);
  });

  it("closes a local order the venue no longer lists; skips a recently sent one", async () => {
    const s = init();
    const old = s.live();
    const young = s.live({ exchangeOrderId: "0x" + "bb".repeat(32), submittedAt: NOW - RECONCILE_RECENT_MS / 2 });
    s.venue.open = [];
    await s.rec.run("a1", "periodic");
    expect(s.core.router.order(old.id)?.status).toBe("cancelled");
    expect(s.core.router.order(young.id)?.status).toBe("open");
    expect(s.summaries()[0]).toMatchObject({ localLiveOrders: 2, finalized: 1 });
    expect(s.botLogs().at(-1)!.message).toBe("Reconciled with the exchange: 1 order closed");

    // At start-up nothing is skipped.
    await s.rec.run("a1", "startup");
    expect(s.core.router.order(young.id)?.status).toBe("cancelled");
  });

  it("tells only the owning bot about its closed order; an account-level finding goes to every bot", async () => {
    const s = init();
    const other = s.addBot({ id: "b2" });
    s.live();
    s.venue.open = [];
    await s.rec.run("a1", "periodic");
    const logsOf = (botId: string) =>
      s
        .kinds("log")
        .map((r) => (r as unknown as { row: { botId: string; message: string } }).row)
        .filter((l) => l.botId === botId && l.message.startsWith("Reconciled"));
    expect(logsOf("b1").map((l) => l.message)).toEqual(["Reconciled with the exchange: 1 order closed"]);
    expect(logsOf(other.id)).toEqual([]);

    s.venue.open = [venueOrder({ id: ("0x" + "cc".repeat(32)) as never })];
    await s.rec.run("a1", "periodic");
    expect(logsOf("b1").at(-1)!.message).toBe("Reconciled with the exchange: 1 unattributed order(s)");
    expect(logsOf(other.id).map((l) => l.message)).toEqual(["Reconciled with the exchange: 1 unattributed order(s)"]);
  });

  it("warns about a position mismatch only when two consecutive runs disagree", async () => {
    const s = init();
    s.rt.state.positions.set("t-up", position({ shares: 10n * M, costBasis: 5n * M }));
    await s.rec.run("a1", "periodic");
    expect(s.notes).toEqual([]);
    expect(s.summaries()[0]).toMatchObject({ positionMismatches: [], positionsUnconfirmed: 1 });
    expect(s.botLogs()).toEqual([]);

    await s.rec.run("a1", "periodic");
    expect(s.summaries()[1]!.positionMismatches).toEqual([{ tokenId: "t-up", bots: String(10n * M), account: "0" }]);
    expect(s.notes.map((n) => [n.title, n.dedupeKey])).toEqual([["Position mismatch", "reconcile-position:a1:t-up"]]);
    expect(s.botLogs()).toContainEqual(
      expect.objectContaining({
        level: "WARN",
        category: "SYSTEM",
        message: "Position mismatch: bots hold 10 shares Up, the account 0 (Test market). Not corrected automatically.",
      }),
    );

    // A lasting mismatch is reported once per episode (the summary keeps listing it).
    const logged = s.botLogs().length;
    await s.rec.run("a1", "periodic");
    expect(s.summaries()[2]!.positionMismatches).toHaveLength(1);
    expect(s.botLogs()).toHaveLength(logged);
    expect(s.notes).toHaveLength(1);

    // The account catching up ends the episode; a single disagreement after that is not reported, a lasting one is.
    s.venue.positions = [{ assetId: "t-up", size: 10n * M } as VenuePosition];
    await s.rec.run("a1", "periodic");
    s.venue.positions = [];
    await s.rec.run("a1", "periodic");
    expect(s.botLogs()).toHaveLength(logged);
    await s.rec.run("a1", "periodic");
    expect(s.botLogs().filter((l) => l.level === "WARN")).toHaveLength(2);
  });

  describe("an order whose id was lost with its worker", () => {
    /** Handed to the venue a minute ago; nobody knows its hash. */
    const lose = (s: ReturnType<typeof init>, over: Parameters<typeof order>[0] = {}, rt = s.rt) => {
      const o = order({
        id: `lost${rt.id}${rt.state.nextClientSeq}`,
        clientSeq: rt.state.nextClientSeq++,
        botId: rt.id,
        status: "unknown",
        exchangeOrderId: null,
        createdAt: NOW - 60_000,
        submittedAt: NOW - 60_000,
        ...over,
      });
      s.core.router.adopt(rt, o);
      return o;
    };

    it("is found among the open orders, by the search of the router and by a run", async () => {
      for (const how of ["search", "run"] as const) {
        const s = init();
        const o = lose(s);
        s.venue.open = [venueOrder()];
        if (how === "search") await s.rec.findLost("a1");
        else await s.rec.run("a1", "periodic");
        expect(o, how).toMatchObject({ status: "open", exchangeOrderId: HASH });
        expect(s.notes).toEqual([]);
        if (how === "run") expect(s.summaries()[0]).toMatchObject({ restored: 1, unattributedOrders: [] });
      }
    });

    it("is found by its trade when it is no longer open, and the fill is booked once", async () => {
      const s = init();
      const o = lose(s, { type: "MARKET", tif: "FAK", size: 0n, amount: 5n * M });
      s.venue.byHash.set(HASH, venueOrder({ status: "matched", orderType: "FAK", sizeMatched: 10n * M }));
      s.venue.trades = [venueTrade()];
      await s.rec.findLost("a1");
      await s.rec.run("a1", "periodic");
      expect(o).toMatchObject({ status: "filled", exchangeOrderId: HASH, filled: 10n * M });
      expect(s.kinds("trade")).toHaveLength(1);
      expect(s.rt.state.positions.get("t-up")!.shares).toBe(10n * M);
    });

    it("is not taken for an order that differs, is older or belongs to another key", async () => {
      for (const over of [
        { assetId: "t-down" },
        { side: "SELL" },
        { price: 490_000n },
        { originalSize: 11n * M },
        { orderType: "GTD" },
        { createdAt: NOW - 10 * 60_000 },
        { owner: "someone" },
      ] satisfies Partial<VenueOrder>[]) {
        const s = init();
        const o = lose(s);
        s.venue.open = [venueOrder(over)];
        await s.rec.findLost("a1");
        expect(
          o,
          JSON.stringify(over, (_k, v: unknown) => (typeof v === "bigint" ? `${v}` : v)),
        ).toMatchObject({
          status: "unknown",
          exchangeOrderId: null,
        });
      }
    });

    it("is not taken for a finished order whose fill is already stored", async () => {
      const s = init();
      const o = lose(s, { type: "MARKET", tif: "FAK", size: 0n, amount: 5n * M });
      s.venue.byHash.set(HASH, venueOrder({ status: "matched", orderType: "FAK", sizeMatched: 10n * M }));
      s.venue.trades = [venueTrade()];
      s.stored.push({ tradeId: "tr1", exchangeOrderId: HASH, rec: null });
      await s.rec.run("a1", "periodic");
      expect(o).toMatchObject({ status: "unknown", exchangeOrderId: null });
      expect(s.kinds("trade")).toEqual([]);
    });

    it("two orders of one bot are both found; orders of two bots that both fit are left to the operator", async () => {
      const s = init();
      const [a, b] = [lose(s), lose(s)];
      s.venue.open = [venueOrder(), venueOrder({ id: `0x${"bb".repeat(32)}` as never })];
      await s.rec.findLost("a1");
      expect([a.exchangeOrderId, b.exchangeOrderId]).toEqual(s.venue.open.map((v) => v.id));

      const s2 = init();
      const other = s2.addBot({ id: "b2" });
      const [c, d] = [lose(s2), lose(s2, {}, other)];
      s2.venue.open = [venueOrder()];
      await s2.rec.run("a1", "periodic");
      expect([c.exchangeOrderId, d.exchangeOrderId]).toEqual([null, null]);
      expect(s2.notes).toEqual([expect.objectContaining({ title: "Unattributed Astra order" })]);
    });

    it("a search that cannot read the account fails, so its silence is never taken for an answer", async () => {
      const s = init();
      lose(s);
      s.venue.gate = Promise.reject(new Error("fetch failed"));
      await expect(s.rec.findLost("a1")).rejects.toThrow("fetch failed");
    });
  });

  it("coalesces requests: one run in flight, one queued", async () => {
    const s = init();
    s.rec.start();
    let release!: () => void;
    s.venue.gate = new Promise<void>((r) => (release = r));
    s.rec.request("a1", "ws_reconnect");
    s.rec.request("a1", "periodic");
    s.rec.request("a1", "ws_reconnect");
    await Promise.resolve();
    expect(s.venue.calls).toEqual(["open:a1"]);
    s.venue.gate = null;
    release();
    await settle(() => s.summaries().length === 2);
    expect(s.summaries().map((x) => x.trigger)).toEqual(["ws_reconnect", "ws_reconnect"]);
  });

  it("a start-up run with listenAt still finalizes an order loaded unsent, not one sent after listenAt", async () => {
    const s = init();
    const unsent = order({
      id: "c-unsent",
      clientSeq: s.rt.state.nextClientSeq++,
      status: "pending_submit",
      exchangeOrderId: null,
      submittedAt: null,
    });
    s.core.router.adopt(s.rt, unsent);
    const late = s.live({ submittedAt: NOW + 5_000 });
    await s.rec.run("a1", "startup", { listenAt: NOW });
    expect(unsent.status).toBe("rejected");
    expect(late.status).toBe("open");
    expect(s.summaries()[0]!.finalized).toBe(1);
  });

  it("a start-up request waits for a run of another kind instead of joining it", async () => {
    const s = init();
    let release!: () => void;
    s.venue.gate = new Promise<void>((r) => (release = r));
    const periodic = s.rec.run("a1", "periodic");
    const startup = s.rec.run("a1", "startup");
    const again = s.rec.run("a1", "periodic");
    await Promise.resolve();
    expect(s.venue.calls).toEqual(["open:a1"]);
    s.venue.gate = null;
    release();
    await Promise.all([periodic, startup, again]);
    expect(s.summaries().map((x) => x.trigger)).toEqual(["periodic", "startup"]);
  });

  it("a failed start-up reconciliation sends the account's running bots to error", async () => {
    const s = init();
    s.venue.gate = Promise.reject(new Error("HTTP 500"));
    s.venue.gate.catch(() => {});
    await s.rec.startup();
    expect(s.rt.state.status).toBe("error");
    expect(s.rt.state.errorMessage).toBe("Reconciliation with the exchange failed after restart: HTTP 500");
  });
});

async function settle(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setImmediate(r));
  expect(cond()).toBe(true);
}
