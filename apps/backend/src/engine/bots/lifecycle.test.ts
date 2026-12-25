import { afterEach, describe, expect, it } from "vitest";
import type { RedeemOutcome } from "../../venues/types.js";
import type { MarketRuntime, MarketStatus } from "../model.js";
import { M, NOW, order, position } from "../risk/__fixtures__/state.js";
import { setup } from "./__fixtures__/core.js";
import { SYNC_DEBOUNCE_MS } from "./core.js";
import {
  LIFECYCLE_TICK_MS,
  MarketLifecycle,
  REDEEM_BACKOFF_MS,
  REDEEM_FAILED_RETRY_MS,
  REDEEM_MAX_ATTEMPTS,
  REDEEM_MIN_INTERVAL_MS,
  REDEEM_POLL_MS,
  SETTLE_ORDERS_WAIT_MS,
  type LifecycleAccounts,
} from "./lifecycle.js";

function init() {
  const t = setup();
  const rt = t.addBot({ name: "Alpha" });
  let listener: ((m: MarketRuntime, prev: MarketStatus) => void) | null = null;
  const acc = {
    ready: new Set<string>(["m1"]),
    redeems: 0,
    fail: 0,
    error: "relayer 503",
    balances: new Map<string, bigint>(),
    outcome: { txHash: "0xtx", payout: 10n * M } as RedeemOutcome,
  };
  const accounts: LifecycleAccounts = {
    isOpen: () => true,
    redeemable: async () => acc.ready,
    redeem: async (_a, _m, onSubmitted) => {
      acc.redeems++;
      if (acc.fail-- > 0) throw new Error(acc.error);
      onSubmitted("relayer-tx");
      return acc.outcome;
    },
    redeemWait: async () => acc.outcome,
    tokenBalances: async () => acc.balances,
    cash: async () => 1_010n * M,
  };
  const lc = new MarketLifecycle({
    core: t.core,
    catalog: {
      get: (id) => (id === t.m.id ? t.m : undefined),
      ensure: async () => t.m,
      currentOfSeries: async () => null,
      nextOfSeries: async () => null,
      closeExpired: () => {},
      checkResolutions: async () => {},
      seriesLabel: () => null,
      setStatusListener: (fn) => (listener = fn),
    },
    hub: { retain: () => {}, release: () => {} },
    scheduler: t.scheduler,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  lc.setAccounts(accounts);
  const setStatus = (status: MarketStatus, winner: string | null = null) => {
    const prev = t.m.status;
    t.m.status = status;
    t.m.winningOutcome = winner;
    listener!(t.m, prev);
  };
  const botLogs = () =>
    t.kinds("log").map((r) => (r as unknown as { row: { level: string; category: string; message: string } }).row);
  const rows = (kind: "trade" | "redemption" | "position") =>
    t.kinds(kind).map((r) => (r as unknown as { row: Record<string, unknown> }).row);
  current = t;
  return { ...t, rt, lc, acc, setStatus, botLogs, rows };
}

let current: ReturnType<typeof setup> | null = null;
afterEach(() => {
  current?.scheduler.stop();
  current = null;
});

describe("MarketLifecycle — market closed", () => {
  it("releases the closed market's tokens except those the bot holds", async () => {
    const s = init();
    await s.core.restore(s.rt);
    expect(s.rt.active).toBe(true);
    s.rt.state.positions.set("t-up", position({ shares: 10n * M, costBasis: 4n * M }));
    s.core.syncTokens(s.rt);
    expect([s.retained.get("t-up"), s.retained.get("t-down")]).toEqual([1, 1]);
    s.lc.start();
    s.setStatus("closed");
    expect([s.retained.get("t-up"), s.retained.get("t-down")]).toEqual([1, 0]);
  });
});

describe("MarketLifecycle — resolution and redeem", () => {
  it("resolves a winner (pending redeem) and a loser (final at once), notifies once, then redeems", async () => {
    const s = init();
    const acct = s.rt.state.acct;
    s.rt.state.positions.set("t-up", position({ shares: 10n * M, costBasis: 4n * M }));
    s.rt.state.positions.set(
      "t-down",
      position({ tokenId: "t-down", outcome: "Down", shares: 5n * M, costBasis: 3n * M }),
    );
    s.lc.start();
    s.setStatus("closed");
    expect(s.botLogs().map((l) => l.message)).toContain("Market closed — awaiting resolution: Test market");

    s.setStatus("resolved", "Up");
    expect(s.rt.state.positions.size).toBe(0);
    const up = s.core.resolved.get("p-t-up")!;
    expect(up).toMatchObject({ status: "resolved", payout: 10n * M, redeemStatus: "pending", realizedPnl: 6n * M });
    expect(s.core.resolved.get("p-t-down")).toMatchObject({ payout: 0n, redeemStatus: "redeemed" });
    expect(acct.realizedPnl).toBe(3n * M);
    expect(acct.pendingRedemption).toBe(10n * M);
    const msgs = s.botLogs().map((l) => l.message);
    expect(msgs).toContain("Market resolved: Up won — redeeming 10 shares Up");
    expect(msgs).toContain("Market resolved: Up won. 5 shares Down expired worthless (−$3.00)");
    expect(s.rows("trade").map((r) => [r.kind, r.amountMicros])).toEqual([
      ["resolution", 10n * M],
      ["resolution", 0n],
    ]);
    expect(s.notes).toEqual([
      expect.objectContaining({
        severity: "info",
        title: "Market resolved",
        message: "Test market: Up won. Alpha redeemed +$10.00.",
        link: "/bots/b1",
      }),
    ]);

    // The next tick redeems (the resolution resets the redeem poll).
    await s.advance(LIFECYCLE_TICK_MS);
    expect(s.acc.redeems).toBe(1);
    expect(up.redeemStatus).toBe("redeemed");
    expect(acct.cash).toBe(110n * M);
    expect(acct.pendingRedemption).toBe(0n);
    expect(s.botLogs().map((l) => l.message)).toContain("Market resolved: Up won. Redeemed 10 shares → +$10.00");
    expect(s.rows("redemption").at(-1)).toMatchObject({
      state: "confirmed",
      payoutTotalMicros: 10n * M,
      relayerTxId: "relayer-tx",
    });
    expect(s.rows("trade").at(-1)).toMatchObject({ kind: "redeem", amountMicros: 10n * M, txHash: "0xtx" });
    await s.advance(SYNC_DEBOUNCE_MS);
    expect(s.syncs).toContain("a1");
  });

  it("a canceled market pays 50¢ a share", async () => {
    const s = init();
    s.rt.state.positions.set("t-up", position({ shares: 10n * M, costBasis: 4n * M }));
    s.lc.start();
    s.setStatus("canceled");
    expect(s.core.resolved.get("p-t-up")).toMatchObject({ payout: 5n * M, realizedPnl: 1n * M });
    expect(s.botLogs().at(-1)!.message).toBe("Market canceled: Test market — redeeming 10 shares Up @ 50¢");
    expect(s.notes[0]).toMatchObject({
      title: "Market canceled",
      message: "Test market: market canceled, 50¢ per share refunded. Alpha redeemed +$5.00.",
    });
  });

  it("a resolution without a known winner leaves the positions open", () => {
    const s = init();
    s.rt.state.positions.set("t-up", position());
    s.lc.start();
    s.setStatus("resolved", null);
    expect(s.rt.state.positions.get("t-up")!.status).toBe("open");
    expect(s.notes).toEqual([]);
  });

  it("waits for the bot's live orders in the market, at most SETTLE_ORDERS_WAIT_MS", async () => {
    const s = init();
    s.rt.state.positions.set("t-up", position());
    const o = order({ id: "c1", status: "reconciling", exchangeOrderId: "0x" + "cc".repeat(32), submittedAt: NOW });
    s.core.router.restoreOrder(s.rt, o, null);
    s.lc.start();
    s.setStatus("resolved", "Up");
    expect(s.rt.state.positions.get("t-up")!.status).toBe("open");
    await s.advance(SETTLE_ORDERS_WAIT_MS - 1_000, 1_000);
    expect(s.rt.state.positions.get("t-up")!.status).toBe("open");
    await s.advance(2_000, 1_000);
    expect(s.rt.state.positions.size).toBe(0);
    expect(s.core.resolved.get("p-t-up")!.payout).toBe(10n * M);
  });

  it("retries a failed redeem with backoff and marks the positions failed after the last attempt", async () => {
    const s = init();
    s.acc.fail = REDEEM_MAX_ATTEMPTS;
    s.acc.balances.set("t-up", 10n * M);
    s.rt.state.positions.set("t-up", position());
    s.lc.start();
    s.setStatus("resolved", "Up");
    await s.advance(LIFECYCLE_TICK_MS);
    expect(s.acc.redeems).toBe(1);
    const p = s.core.resolved.get("p-t-up")!;
    expect(p.redeemStatus).toBe("submitted");
    for (let i = 1; i < REDEEM_MAX_ATTEMPTS; i++) await s.advance(REDEEM_BACKOFF_MS * i + LIFECYCLE_TICK_MS, 1_000);
    expect(s.acc.redeems).toBe(REDEEM_MAX_ATTEMPTS);
    expect(p.redeemStatus).toBe("failed");
    expect(s.notes.at(-1)).toMatchObject({ severity: "error", title: "Redemption failed" });
    expect(s.botLogs().at(-1)).toMatchObject({
      level: "ERROR",
      category: "BALANCE",
      message: "Redemption of $10.00 failed after 5 attempts: relayer 503 — retrying in 10 minutes",
    });
  });

  it("a failure that keeps repeating is logged and notified once, with the first line of the error", async () => {
    const s = init();
    s.acc.fail = REDEEM_MAX_ATTEMPTS * 3;
    s.acc.error = "HTTP request failed.\n\nURL: https://rpc.example\nRequest body: {}";
    s.acc.balances.set("t-up", 10n * M);
    s.rt.state.positions.set("t-up", position());
    s.lc.start();
    s.setStatus("resolved", "Up");
    await s.advance(LIFECYCLE_TICK_MS);
    for (let i = 1; i < REDEEM_MAX_ATTEMPTS; i++) await s.advance(REDEEM_BACKOFF_MS * i + LIFECYCLE_TICK_MS, 1_000);
    const failures = () => s.botLogs().filter((l) => l.message.startsWith("Redemption of"));
    expect(failures().map((l) => l.message)).toEqual([
      "Redemption of $10.00 failed after 5 attempts: HTTP request failed. — retrying in 10 minutes",
    ]);
    // The 10-minute retry fails again: nothing new for the user.
    await s.advance(REDEEM_FAILED_RETRY_MS + 20 * REDEEM_BACKOFF_MS, 1_000);
    expect(s.acc.redeems).toBeGreaterThan(REDEEM_MAX_ATTEMPTS);
    expect(failures()).toHaveLength(1);
    expect(s.notes.filter((n) => n.title === "Redemption failed")).toEqual([
      expect.objectContaining({ dedupeKey: "redeem-failed:a1" }),
    ]);
  });

  it("submits at most one redeem a minute per account", async () => {
    const s = init();
    s.rt.state.positions.set("t-up", position());
    s.lc.start();
    s.setStatus("resolved", "Up");
    await s.advance(LIFECYCLE_TICK_MS);
    expect(s.acc.redeems).toBe(1);
    s.core.resolved.set("p2", position({ id: "p2", status: "resolved", payout: 2n * M, redeemStatus: "pending" }));
    await s.advance(REDEEM_POLL_MS, 1_000);
    expect(s.acc.redeems).toBe(1);
    await s.advance(REDEEM_MIN_INTERVAL_MS - REDEEM_POLL_MS + LIFECYCLE_TICK_MS, 1_000);
    expect(s.acc.redeems).toBe(2);
  });

  it("a retry whose token balances are already zero confirms without a new transaction", async () => {
    const s = init();
    s.acc.fail = 1;
    s.acc.balances.set("t-up", 0n);
    s.rt.state.positions.set("t-up", position());
    s.lc.start();
    s.setStatus("resolved", "Up");
    await s.advance(LIFECYCLE_TICK_MS);
    await s.advance(REDEEM_BACKOFF_MS + LIFECYCLE_TICK_MS, 1_000);
    expect(s.acc.redeems).toBe(1);
    expect(s.core.resolved.get("p-t-up")!.redeemStatus).toBe("redeemed");
  });

  it("sends no Relayer transaction while the redemptions row is not committed; drops the batch when it is dead-lettered", async () => {
    const s = init();
    s.acc.balances.set("t-up", 10n * M);
    s.rt.state.positions.set("t-up", position());
    s.persistState.outcome = "timeout";
    s.lc.start();
    s.setStatus("resolved", "Up");
    await s.advance(LIFECYCLE_TICK_MS);
    const p = s.core.resolved.get("p-t-up")!;
    expect(p.redeemStatus).toBe("submitted");
    await s.advance(REDEEM_BACKOFF_MS + LIFECYCLE_TICK_MS, 1_000);
    expect(s.acc.redeems).toBe(0);
    s.persistState.outcome = "deadletter";
    await s.advance(REDEEM_BACKOFF_MS + LIFECYCLE_TICK_MS, 1_000);
    expect(s.acc.redeems).toBe(0);
    expect(p).toMatchObject({ redeemStatus: "pending", redemptionId: null });
    // A later batch whose row commits goes out.
    s.persistState.outcome = "committed";
    await s.advance(REDEEM_POLL_MS + LIFECYCLE_TICK_MS, 1_000);
    expect(s.acc.redeems).toBe(1);
    expect(p.redeemStatus).toBe("redeemed");
  });

  it("recover: a submitted batch with a Relayer transaction waits for it; orphaned submitted positions go back to pending", async () => {
    const s = init();
    const a = position({
      id: "pa",
      status: "resolved",
      payout: 10n * M,
      redeemStatus: "submitted",
      redemptionId: "r1",
    });
    const b = position({
      id: "pb",
      tokenId: "t-down",
      status: "resolved",
      payout: 2n * M,
      redeemStatus: "submitted",
      redemptionId: "gone",
    });
    s.rt.state.acct.pendingRedemption = 12n * M;
    s.acc.ready = new Set();
    s.lc.recover([a, b], [{ id: "r1", accountId: "a1", relayerTxId: "relayer-tx", attempts: 1, createdAt: NOW }]);
    expect(b.redeemStatus).toBe("pending");
    s.lc.start();
    await s.advance(LIFECYCLE_TICK_MS * 2);
    expect(s.acc.redeems).toBe(0);
    expect(a.redeemStatus).toBe("redeemed");
    expect(s.rows("redemption").at(-1)).toMatchObject({ id: "r1", state: "confirmed" });
    expect(REDEEM_POLL_MS).toBeGreaterThan(LIFECYCLE_TICK_MS);
  });
});
