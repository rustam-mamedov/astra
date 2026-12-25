import { describe, expect, it } from "vitest";
import {
  computeMetrics,
  toBot,
  toBotLog,
  toEquityPoint,
  toLedgerEntry,
  toOrder,
  toPosition,
  toTrade,
} from "../../api/read/mappers.js";
import { computeLiveMetrics } from "../accounting/metrics.js";
import type { EngineOrderStatus } from "../model.js";
import type { PersistRecord } from "../ports.js";
import { prepare } from "../persist/apply.js";
import { M, NOW, bot, order, position } from "../risk/__fixtures__/state.js";
import {
  botDto,
  botSet,
  equityDto,
  equityRow,
  ledgerDto,
  ledgerRow,
  logDto,
  logRow,
  metricsDto,
  orderDto,
  orderRow,
  positionDto,
  positionRow,
  tradeDto,
  tradeRow,
  type LedgerRecord,
  type LogRecord,
  type TradeRecord,
} from "./dto.js";

/**
 * The UI gets one entity from two places: as an event built from the engine's memory, and from the api, which maps the
 * stored row. A difference would make values jump on a page reload, so each case sends one state both ways.
 */

/** The row as the api reads it back: normalized by the persist worker's own validation. */
function stored(rec: PersistRecord): never {
  const { ok, bad } = prepare([rec]);
  expect(bad).toEqual([]);
  return ok[0]!.row as never;
}

describe("engine entities equal the api's entities of the stored row", () => {
  it.each<EngineOrderStatus>([
    "pending_submit",
    "open",
    "partially_filled",
    "pending_cancel",
    "unknown",
    "reconciling",
    "filled",
    "cancelled",
    "rejected",
  ])("an order in status %s", (status) => {
    const o = order({
      status,
      statusBeforeCancel: status === "pending_cancel" ? "partially_filled" : null,
      filled: (3n * M) / 2n,
      rejectReason: status === "rejected" ? "not enough balance" : null,
    });
    expect(toOrder(stored({ kind: "order", row: orderRow(o, NOW) }))).toEqual(orderDto(o));
  });

  it("a MARKET BUY keeps its amount", () => {
    const o = order({ type: "MARKET", tif: "FAK", size: 0n, amount: 12_345_678n });
    expect(orderDto(o).amount).toBe("12.345678");
    expect(toOrder(stored({ kind: "order", row: orderRow(o, NOW) }))).toEqual(orderDto(o));
  });

  it.each([
    ["with a mark", 430_000n],
    ["valued at its average price without one", null],
  ])("an open position %s", (_, mark) => {
    const p = position({ shares: 7_000_001n, costBasis: 3_100_007n, realizedPnl: -5n });
    const market = { lastPrices: mark === null ? {} : { [p.outcome]: "0.43" } };
    const row = stored({ kind: "position", row: positionRow(p, NOW) });
    expect(toPosition(row, market)).toEqual(positionDto(p, mark));
  });

  it("a resolved position", () => {
    const p = position({
      status: "resolved",
      payout: 7n * M,
      realizedPnl: 4n * M,
      closedAt: NOW,
      redeemStatus: "pending",
    });
    expect(toPosition(stored({ kind: "position", row: positionRow(p, NOW) }), undefined)).toEqual(positionDto(p, null));
  });

  it.each<Partial<TradeRecord>>([
    { kind: "fill", side: "BUY", liquidityRole: "taker", fee: 12_340n },
    { kind: "fill", side: "SELL", liquidityRole: "maker", realizedPnl: -1_500_000n },
    { kind: "redeem", side: null, orderId: null, realizedPnl: 0n, redemptionId: "r1" },
  ])("a trade: $kind $side", (over) => {
    const t: TradeRecord = {
      id: "t1",
      botId: "b1",
      accountId: "a1",
      orderId: "o1",
      marketId: "m1",
      tokenId: "T-UP",
      outcome: "Up",
      exchangeTradeId: "x1",
      exchangeOrderId: "0x1",
      positionId: "p1",
      kind: "fill",
      side: "BUY",
      liquidityRole: null,
      price: 400_000n,
      shares: 10n * M,
      amount: 4n * M,
      fee: 0n,
      realizedPnl: null,
      settlementStatus: "matched",
      txHash: null,
      ts: NOW,
      ...over,
    };
    expect(toTrade(stored({ kind: "trade", row: tradeRow(t) }))).toEqual(tradeDto(t));
  });

  it("a ledger entry, an equity point and a log line", () => {
    const l: LedgerRecord = {
      id: "l1",
      botId: "b1",
      type: "top_up",
      amount: 25n * M,
      capitalAfter: 125n * M,
      ts: NOW,
      commandId: "c1",
    };
    expect(toLedgerEntry(stored({ kind: "ledger", row: ledgerRow(l) }))).toEqual(ledgerDto(l));

    const point = stored({ kind: "equity", row: equityRow("b1", NOW, 101n * M, 100n * M, "1m") });
    expect(toEquityPoint(point)).toEqual(equityDto("b1", NOW, 101n * M, 100n * M));

    const log: LogRecord = {
      id: "g1",
      botId: "b1",
      ts: NOW,
      level: "INFO",
      category: "SYSTEM",
      message: "Started",
      context: { orders: 2 },
      event: "restart_resumed",
    };
    expect(toBotLog(stored({ kind: "log", row: logRow(log) }))).toEqual(logDto(log));
  });

  it("a bot with its metrics", () => {
    const s = bot({ startedAt: NOW - 60_000, runningSince: NOW - 60_000, runtimeMs: 5_500, lastActiveAt: NOW - 1_000 });
    Object.assign(s.acct, {
      cash: 61n * M,
      capital: 100n * M,
      peakCapital: 120n * M,
      realizedPnl: 3n * M,
      pendingRedemption: 2n * M,
      feesPaid: 70_001n,
      tradesCount: 9,
      closedPositionsCount: 7,
      winsCount: 4,
      sumClosedPnl: 3n * M,
      maxDdUsd: 6n * M,
      maxDdRatio: 50_000n,
      pnlPeak: 5n * M,
    });
    s.reservedCash = 11n * M;
    const p = position({ shares: 70n * M, costBasis: 30n * M });
    s.positions.set(p.tokenId, p);
    const mark = 510_000n;

    const metrics = metricsDto(
      s,
      computeLiveMetrics(s.acct, [p], () => mark),
      {
        openPositions: 1,
        awaitingResolution: 1,
        openOrders: 2,
        pnlDayBase: M,
      },
    );
    const row = {
      ...(stored({ kind: "bot.update", id: s.id, set: botSet(s, NOW) }) as object),
      id: s.id,
      accountId: s.accountId,
      strategyId: s.strategyId,
      strategyVersion: s.strategyVersion,
      mode: "live",
      createdAt: new Date(s.createdAt),
    } as never;
    const derived = {
      openPositions: [stored({ kind: "position", row: positionRow(p, NOW) })],
      markets: new Map([[p.marketId, { status: "closed", lastPrices: { [p.outcome]: "0.51" } }]]),
      reserved: s.reservedCash,
      openOrders: 2,
      pnlDayBase: M,
    };
    expect(computeMetrics(row, derived)).toEqual(metrics);
    expect(toBot(row, derived, new Date(NOW))).toEqual(botDto(s, metrics, NOW));
  });
});
