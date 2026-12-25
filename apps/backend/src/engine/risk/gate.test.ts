import type { BotStatus, TradingSchedule } from "@astra/shared";
import { describe, expect, it } from "vitest";
import {
  CRYPTO_FEES,
  M,
  NOW,
  RISK,
  env,
  limitBuy,
  limitSell,
  market,
  marketBuy,
  marketSell,
  order,
  position,
  type TestEnv,
} from "./__fixtures__/state.js";
import { checkOrder, compileRiskLimits, exposureLimit, type GateResult } from "./gate.js";
import { R, R_ACCOUNT_STATUS, R_CLOSE_STATUS, R_MARKET_STATUS } from "./reasons.js";
import { applyReserve } from "./reserves.js";

const check = (r: GateResult): string => (r.ok ? "pass" : r.check);

/** Blocks Mondays 14:00–15:00 UTC: `NOW` (Mon 2026-09-21 14:13:20 UTC) is inside. */
const MON_14_UTC: TradingSchedule = {
  mode: "block",
  timezone: "UTC",
  windows: [{ days: [1], start: "14:00", end: "15:00" }],
};
const reason = (r: GateResult): string => (r.ok ? "pass" : r.reason);

/** A second market of the bot with tokens t3 / t4. */
function addMarket2(e: TestEnv): void {
  const m2 = market({
    id: "m2",
    tokens: [
      { outcome: "Yes", tokenId: "t3" },
      { outcome: "No", tokenId: "t4" },
    ],
  });
  e.markets.set("t3", m2);
  e.markets.set("t4", m2);
  e.botMarkets.add("m2");
}

/** Places a live order in the bot's state with its reserve applied. */
function place(e: TestEnv, over: Parameters<typeof order>[0]): void {
  const o = order(over);
  e.bot.orders.set(o.id, o);
  applyReserve(e.bot, o, e.markets.get(o.tokenId) ?? market());
}

describe("checkOrder — happy path", () => {
  it("returns the normalized order", () => {
    const r = checkOrder(env(), limitBuy({ price: 505_000n as never }));
    expect(r).toMatchObject({
      ok: true,
      side: "BUY",
      price: 500_000n,
      size: 10n * M,
      snapped: { from: 505_000n, to: 500_000n },
    });
  });

  it("SELL with a position passes and never asks for the ask / marks / account reserves", () => {
    const e = env();
    e.bot.positions.set("t-up", position());
    expect(checkOrder(e, limitSell()).ok).toBe(true);
    expect(e.calls.bestAsk).toBeUndefined();
    expect(e.calls.mark).toBeUndefined();
    expect(e.calls.accountReservedCash).toBeUndefined();
    expect(e.calls.persistBacklogFull).toBeUndefined();
  });
});

describe("checkOrder — the order of checks", () => {
  it("reports the first failing check, 1 → 13 (2a schedule)", () => {
    const e = env();
    addMarket2(e);
    // Everything broken at once; fixed one at a time.
    e.bot.status = "paused";
    e.bot.halted = true;
    e.account = { ...e.account!, status: "error" };
    e.backlogFull = true;
    e.markets.set("t-up", market({ status: "closed" }));
    e.stale.add("t-up");
    let intent = limitBuy({ price: 0n as never, tif: "FOK", size: (60n * M) as never }); // price, TIF, $30 > $25
    e.limits = { ...compileRiskLimits({ ...RISK, schedule: MON_14_UTC }), maxOpenPositions: 1 };
    e.bot.positions.set("t3", position({ tokenId: "t3", marketId: "m2" })); // 1 position → limit reached
    e.bot.positions.set("t-down", position({ tokenId: "t-down", shares: 10n * M, costBasis: 45n * M })); // $45 on m1
    e.bot.acct.cash = 10n * M;
    e.account.realCashEffective = 5n * M;

    const seen: string[] = [];
    const fixes: Record<string, () => void> = {
      status: () => (e.bot.status = "running"),
      halted: () => (e.bot.halted = false),
      schedule: () => (e.limits = { ...e.limits, schedule: null }),
      account: () => (e.account = { ...e.account!, status: "connected" }),
      backlog: () => (e.backlogFull = false),
      market: () => e.markets.set("t-up", market()),
      stale: () => e.stale.clear(),
      precision: () => (intent = { ...intent, price: 500_000n as never }),
      tif: () => (intent = { ...intent, tif: "GTC" }),
      maxOrder: () => (intent = { ...intent, size: (40n * M) as never }), // $20
      maxPositions: () => (e.limits = { ...e.limits, maxOpenPositions: 10 }),
      exposure: () => (e.limits = { ...e.limits, exposureValue: 1_000n * M }),
      botCash: () => (e.bot.acct.cash = 100n * M),
      accountCash: () => (e.account!.realCashEffective = 1_000n * M),
    };
    for (let i = 0; i < 20; i++) {
      const r = checkOrder(e, intent);
      if (r.ok) break;
      seen.push(r.check);
      fixes[r.check]!();
    }
    expect(seen).toEqual([
      "status",
      "halted",
      "schedule",
      "account",
      "backlog",
      "market",
      "stale",
      "precision",
      "tif",
      "maxOrder",
      "maxPositions",
      "exposure",
      "botCash",
      "accountCash",
    ]);
    expect(checkOrder(e, intent).ok).toBe(true);
  });

  it("SELL: 12 is the last check", () => {
    const e = env();
    const r = checkOrder(e, limitSell());
    expect(check(r)).toBe("botShares");
    expect(reason(r)).toBe("Insufficient shares (0 available)");
  });

  it("stops at the first failure: later env lookups are not made", () => {
    const e = env();
    e.bot.status = "idle";
    checkOrder(e, limitBuy());
    expect(e.calls).toEqual({});
    e.bot.status = "running";
    e.stale.add("t-up");
    checkOrder(e, limitBuy());
    expect(e.calls.bestAsk).toBeUndefined();
  });
});

describe("check 1 — bot status", () => {
  it.each(["idle", "paused", "stopping", "stopped", "error"] as BotStatus[])("%s → not running", (status) => {
    const e = env();
    e.bot.status = status;
    expect(checkOrder(e, limitBuy())).toBe(R.notRunning);
    e.bot.positions.set("t-up", position());
    expect(checkOrder(e, limitSell())).toBe(R.notRunning);
  });

  it("archived bot is refused, even for closing", () => {
    const e = env();
    e.bot.archived = true;
    e.bot.positions.set("t-up", position());
    expect(checkOrder(e, limitBuy())).toBe(R.archived);
    expect(checkOrder(e, marketSell(), "close_position")).toBe(R.archived);
  });

  it("closing SELL: Close position in running / paused / stopped / error, stop & close in stopping", () => {
    const allowed: Record<"close_position" | "stop_close", BotStatus[]> = {
      close_position: ["running", "paused", "stopped", "error"],
      stop_close: ["stopping"],
    };
    const statuses: BotStatus[] = ["idle", "running", "paused", "stopping", "stopped", "error"];
    for (const action of ["close_position", "stop_close"] as const) {
      for (const status of statuses) {
        const e = env();
        e.bot.status = status;
        e.bot.positions.set("t-up", position());
        const r = checkOrder(e, marketSell(), action);
        if (allowed[action].includes(status)) expect(r.ok, `${action} in ${status}`).toBe(true);
        else expect(r, `${action} in ${status}`).toBe(R_CLOSE_STATUS[status]);
      }
    }
    expect(R_CLOSE_STATUS.stopping.reason).toBe("Cannot close positions while the bot is stopping");
  });

  it("the closing flag is ignored for BUY", () => {
    const e = env();
    e.bot.status = "paused";
    expect(checkOrder(e, limitBuy(), "close_position")).toBe(R.notRunning);
  });
});

describe("check 2 — halted", () => {
  it("blocks strategy intents, not closing SELLs", () => {
    const e = env();
    e.bot.halted = true;
    e.bot.positions.set("t-up", position());
    expect(checkOrder(e, limitBuy())).toBe(R.halted);
    expect(checkOrder(e, limitSell())).toBe(R.halted);
    expect(checkOrder(e, marketSell(), "close_position").ok).toBe(true);
  });
});

describe("check 3 — account", () => {
  it("connected and balance_mismatch trade; error / approvals_required do not", () => {
    const e = env();
    e.account!.status = "balance_mismatch";
    expect(checkOrder(e, limitBuy()).ok).toBe(true);
    e.account!.status = "error";
    expect(checkOrder(e, limitBuy())).toBe(R_ACCOUNT_STATUS.error);
    expect(R_ACCOUNT_STATUS.error.reason).toBe("Account is in Error state");
    e.account!.status = "approvals_required";
    expect(reason(checkOrder(e, limitBuy()))).toBe("Account is in Approvals required state");
  });

  it("close-only: only the closing SELLs of the platform pass, although the mode puts the account into error", () => {
    const e = env();
    e.bot.positions.set("t-up", position());
    e.account!.closedOnly = true;
    for (const status of ["error", "connected"] as const) {
      e.account!.status = status;
      e.bot.status = "running";
      expect(checkOrder(e, limitBuy())).toBe(R.closeOnly);
      expect(checkOrder(e, limitSell())).toBe(R.closeOnly);
      expect(checkOrder(e, marketSell(), "close_position").ok).toBe(true);
      e.bot.status = "stopping";
      expect(checkOrder(e, marketSell(), "stop_close").ok).toBe(true);
      // It reduces a position of the bot, never more than that.
      expect(checkOrder(e, marketSell({ tokenId: "t-down" }), "stop_close")).toBe(R.noPositionToClose);
      expect(checkOrder(e, limitBuy(), "stop_close")).toBe(R.notRunning);
    }
    e.location = "blocked";
    expect(checkOrder(e, marketSell(), "stop_close")).toBe(R.geoblocked);
  });

  it("any other account error, a geoblock and a missing account stop closing SELLs too", () => {
    const e = env();
    e.bot.positions.set("t-up", position());
    e.account!.status = "error";
    expect(checkOrder(e, marketSell(), "close_position")).toBe(R_ACCOUNT_STATUS.error);
    e.account!.status = "connected";
    e.location = "blocked";
    expect(checkOrder(e, marketSell(), "close_position")).toBe(R.geoblocked);
    e.location = "allowed";
    e.account = undefined;
    expect(checkOrder(e, limitBuy())).toBe(R.accountMissing);
    expect(checkOrder(e, marketSell(), "close_position")).toBe(R.accountMissing);
  });
});

describe("server location", () => {
  it("no live order goes out before the venue has said that this host may trade", () => {
    const e = env();
    e.location = "unknown";
    e.bot.positions.set("t-up", position());
    expect(checkOrder(e, limitBuy())).toBe(R.locationUnknown);
    expect(checkOrder(e, marketSell(), "close_position")).toBe(R.locationUnknown);
    e.location = "allowed";
    expect(checkOrder(e, limitBuy()).ok).toBe(true);
  });
});

describe("persister backlog", () => {
  it("refuses BUYs only", () => {
    const e = env();
    e.backlogFull = true;
    e.bot.positions.set("t-up", position());
    expect(checkOrder(e, limitBuy())).toBe(R.backlog);
    expect(checkOrder(e, marketBuy())).toBe(R.backlog);
    expect(checkOrder(e, limitSell()).ok).toBe(true);
    expect(checkOrder(e, marketSell(), "close_position").ok).toBe(true);
  });
});

describe("check 4 — market", () => {
  it("unknown, not open, not accepting orders", () => {
    const e = env();
    expect(checkOrder(e, limitBuy({ tokenId: "nope" }))).toBe(R.unknownMarket);
    for (const status of ["closed", "resolved", "canceled"] as const) {
      e.markets.set("t-up", market({ status }));
      expect(checkOrder(e, limitBuy())).toBe(R_MARKET_STATUS[status]);
    }
    expect(R_MARKET_STATUS.closed.reason).toBe("Market closed — awaiting resolution");
    e.markets.set("t-up", market({ acceptingOrders: false }));
    expect(checkOrder(e, limitBuy())).toBe(R.notAccepting);
  });

  it("strategy orders only on the bot's current markets; closing SELLs on any open market with a position", () => {
    const e = env();
    e.botMarkets.clear();
    expect(checkOrder(e, limitBuy())).toBe(R.notBotMarket);
    expect(checkOrder(e, marketSell(), "close_position")).toBe(R.noPositionToClose);
    e.bot.positions.set("t-up", position());
    expect(checkOrder(e, limitSell())).toBe(R.notBotMarket);
    expect(checkOrder(e, marketSell(), "close_position").ok).toBe(true);
    // A closed market is closed for closing SELLs as well.
    e.markets.set("t-up", market({ status: "closed" }));
    expect(checkOrder(e, marketSell(), "stop_close")).toBe(R_CLOSE_STATUS.running);
    e.bot.status = "stopping";
    expect(checkOrder(e, marketSell(), "stop_close")).toBe(R_MARKET_STATUS.closed);
  });

  it("a resolved or empty position is no position to close", () => {
    const e = env();
    e.bot.positions.set("t-up", position({ shares: 0n }));
    expect(checkOrder(e, marketSell(), "close_position")).toBe(R.noPositionToClose);
    e.bot.positions.set("t-up", position({ status: "resolved" }));
    expect(checkOrder(e, marketSell(), "close_position")).toBe(R.noPositionToClose);
  });
});

describe("check 5 — stale data", () => {
  it("applies to every order", () => {
    const e = env();
    e.stale.add("t-up");
    e.bot.positions.set("t-up", position());
    expect(checkOrder(e, limitBuy())).toBe(R.stale);
    expect(checkOrder(e, marketSell(), "close_position")).toBe(R.stale);
    expect(checkOrder(e, limitBuy({ tokenId: "t-down" })).ok).toBe(true);
  });
});

describe("checks 6–7 — through normalizeIntent", () => {
  it("passes the best ask for BUYs", () => {
    const e = env({ market: market({ minOrderSize: 1n * M }) });
    const i = limitBuy({ price: 190_000n as never, size: (5n * M) as never });
    expect(checkOrder(e, i).ok).toBe(true);
    e.asks.set("t-up", 190_000n);
    expect(checkOrder(e, i)).toBe(R.marketableBelow1);
  });

  it("uses the engine clock for GTD", () => {
    const e = env();
    expect(checkOrder(e, limitBuy({ tif: "GTD", expiresAt: e.now() + 60_000 }))).toBe(R.gtdTooSoon);
  });
});

describe("check 8 — maxOrderUsd", () => {
  it("LIMIT notional (ceil) boundary", () => {
    const e = env();
    expect(checkOrder(e, limitBuy({ size: (50n * M) as never })).ok).toBe(true); // $25.00
    const r = checkOrder(e, limitBuy({ size: 50_010_000n as never })); // $25.005
    expect(r).toMatchObject({ check: "maxOrder", reason: "Exceeds max order size ($25.00)" });
  });

  it("MARKET BUY: the amount", () => {
    const e = env();
    expect(checkOrder(e, marketBuy({ amount: (25n * M) as never })).ok).toBe(true);
    expect(check(checkOrder(e, marketBuy({ amount: 25_010_000n as never })))).toBe("maxOrder");
  });

  it("SELL notional is limited; closing SELLs are exempt", () => {
    const e = env();
    e.bot.positions.set("t-up", position({ shares: 100n * M }));
    expect(check(checkOrder(e, limitSell({ size: (60n * M) as never })))).toBe("maxOrder");
    expect(check(checkOrder(e, marketSell({ size: (70n * M) as never })))).toBe("maxOrder"); // 70 × 0.4 = $28
    expect(checkOrder(e, marketSell({ size: (100n * M) as never }), "close_position").ok).toBe(true);
  });
});

describe("check 9 — maxOpenPositions", () => {
  function setup(): TestEnv {
    const e = env();
    addMarket2(e);
    e.limits = { ...e.limits, maxOpenPositions: 3, exposureValue: 1_000n * M };
    e.bot.positions.set("t-up", position());
    e.bot.positions.set("t-down", position({ tokenId: "t-down" }));
    place(e, { tokenId: "t3", marketId: "m2", size: 5n * M }); // BUY on a new token
    place(e, { tokenId: "t3", marketId: "m2", size: 5n * M }); // second BUY on it counts once
    return e;
  }

  it("a BUY on another new token is refused at the limit", () => {
    const e = setup();
    const r = checkOrder(e, limitBuy({ tokenId: "t4" }));
    expect(r).toMatchObject({ check: "maxPositions", reason: "Exceeds max open positions (3)" });
    e.limits = { ...e.limits, maxOpenPositions: 4 };
    expect(checkOrder(e, limitBuy({ tokenId: "t4" })).ok).toBe(true);
  });

  it("a position under 0.01 share (unsellable dust) takes no slot", () => {
    const e = setup();
    e.bot.positions.get("t-down")!.shares = 9_999n;
    expect(checkOrder(e, limitBuy({ tokenId: "t4" })).ok).toBe(true);
  });

  it("a BUY on a token that holds only dust opens a new position", () => {
    const e = setup();
    e.bot.positions.get("t-down")!.shares = 9_999n;
    e.limits = { ...e.limits, maxOpenPositions: 2 }; // taken by t-up and the live BUYs on t3
    expect(check(checkOrder(e, limitBuy({ tokenId: "t-down" })))).toBe("maxPositions");
    // Once placed, that BUY takes the third slot.
    place(e, { tokenId: "t-down", size: 5n * M });
    e.limits = { ...e.limits, maxOpenPositions: 3 };
    expect(check(checkOrder(e, limitBuy({ tokenId: "t4" })))).toBe("maxPositions");
  });

  it("tokens with a position or an open BUY pass", () => {
    const e = setup();
    expect(checkOrder(e, limitBuy({ tokenId: "t-up" })).ok).toBe(true);
    expect(checkOrder(e, limitBuy({ tokenId: "t3" })).ok).toBe(true);
  });

  it("a BUY on a token with a position does not count as new; SELLs are not counted", () => {
    const e = setup();
    for (const o of [...e.bot.orders.values()]) e.bot.orders.delete(o.id);
    place(e, { tokenId: "t-up", size: 5n * M }); // BUY on a held token
    place(e, { tokenId: "t4", marketId: "m2", side: "SELL", size: 5n * M });
    e.limits = { ...e.limits, maxOpenPositions: 3 };
    expect(checkOrder(e, limitBuy({ tokenId: "t3" })).ok).toBe(true); // 2 positions + t3 = 3
  });

  it("final BUYs count only while they keep a matched-unbooked reserve", () => {
    const e = setup();
    for (const o of e.bot.orders.values()) {
      o.status = "cancelled";
      applyReserve(e.bot, o, market());
    }
    expect(checkOrder(e, limitBuy({ tokenId: "t4" })).ok).toBe(true);
    const first = [...e.bot.orders.values()][0]!;
    first.venueMatched = 2n * M;
    applyReserve(e.bot, first, market());
    expect(check(checkOrder(e, limitBuy({ tokenId: "t4" })))).toBe("maxPositions");
  });
});

describe("check 10 — maxExposurePerMarket", () => {
  function setup(): TestEnv {
    const e = env();
    addMarket2(e);
    e.bot.positions.set("t-down", position({ tokenId: "t-down", shares: 10n * M, costBasis: 3n * M }));
    e.marks.set("t-down", 400_000n); // $4
    place(e, { tokenId: "t-up", price: 300_000n, size: 20n * M }); // $6 reserved on m1
    e.bot.positions.set("t3", position({ tokenId: "t3", marketId: "m2", shares: 100n * M })); // other market
    e.marks.set("t3", 900_000n);
    place(e, { tokenId: "t4", marketId: "m2", size: 20n * M });
    return e;
  }

  it("positions by mark + BUY reserves of the market + this order, boundary", () => {
    const e = setup();
    const i = limitBuy({ size: (10n * M) as never }); // $5 → total 4 + 6 + 5 = 15
    e.limits = { ...e.limits, exposureValue: 15n * M };
    expect(checkOrder(e, i).ok).toBe(true);
    e.limits = { ...e.limits, exposureValue: 14_999_999n };
    expect(checkOrder(e, i)).toMatchObject({ check: "exposure", reason: "Exceeds max exposure per market ($15.00)" });
  });

  it("no mark → cost basis", () => {
    const e = setup();
    e.marks.delete("t-down");
    e.limits = { ...e.limits, exposureValue: 14n * M }; // 3 + 6 + 5
    expect(checkOrder(e, limitBuy({ size: (10n * M) as never })).ok).toBe(true);
  });

  it("the order's max fee counts (like its reserve)", () => {
    const e = setup();
    e.markets.set("t-up", market(CRYPTO_FEES));
    e.limits = { ...e.limits, exposureValue: 15n * M };
    // + 10 × 0.07 × 0.25 = 0.175
    expect(check(checkOrder(e, limitBuy({ size: (10n * M) as never })))).toBe("exposure");
    e.limits = { ...e.limits, exposureValue: 15_175_000n };
    expect(checkOrder(e, limitBuy({ size: (10n * M) as never })).ok).toBe(true);
  });

  it("percent of peak capital, floored", () => {
    const e = setup();
    e.limits = compileRiskLimits({
      ...RISK,
      maxOpenPositions: 10,
      maxExposurePerMarket: { type: "percent", value: "15" },
    });
    e.bot.acct.peakCapital = 100n * M; // → $15
    expect(checkOrder(e, limitBuy({ size: (10n * M) as never })).ok).toBe(true);
    e.bot.acct.peakCapital = 99_999_999n; // → $14.999999
    expect(check(checkOrder(e, limitBuy({ size: (10n * M) as never })))).toBe("exposure");
  });

  it("SELLs are not limited by exposure", () => {
    const e = setup();
    e.limits = { ...e.limits, exposureValue: 0n };
    expect(checkOrder(e, limitSell({ tokenId: "t-down", size: (5n * M) as never })).ok).toBe(true);
  });
});

describe("check 11 — free bot cash", () => {
  it("cost ≤ cash − reserved − pending command, boundary", () => {
    const e = env();
    e.limits = { ...e.limits, exposureValue: 1_000n * M };
    e.bot.acct.cash = 20n * M;
    place(e, { tokenId: "t-down", size: 20n * M }); // $10 reserved
    e.bot.pendingCommand = 5n * M;
    const i = limitBuy({ size: (10n * M) as never }); // $5
    expect(checkOrder(e, i).ok).toBe(true);
    e.bot.pendingCommand = 5_000_001n;
    expect(checkOrder(e, i)).toMatchObject({ check: "botCash", reason: "Insufficient bot cash ($5.00 available)" });
    e.bot.acct.cash = 0n;
    expect(reason(checkOrder(e, i))).toBe("Insufficient bot cash ($0.00 available)");
  });

  it("includes the max fee; post-only pays none", () => {
    const e = env({ market: market(CRYPTO_FEES) });
    e.bot.acct.cash = 5n * M;
    expect(check(checkOrder(e, limitBuy({ size: (10n * M) as never })))).toBe("botCash"); // 5 + 0.175
    expect(checkOrder(e, limitBuy({ size: (10n * M) as never, postOnly: true })).ok).toBe(true);
    e.bot.acct.cash = 5_175_000n;
    expect(checkOrder(e, limitBuy({ size: (10n * M) as never })).ok).toBe(true);
  });

  it("MARKET BUY: amount + amount × rate", () => {
    const e = env({ market: market(CRYPTO_FEES) });
    e.bot.acct.cash = 5_349_999n;
    expect(check(checkOrder(e, marketBuy({ amount: (5n * M) as never })))).toBe("botCash");
    e.bot.acct.cash = 5_350_000n;
    expect(checkOrder(e, marketBuy({ amount: (5n * M) as never })).ok).toBe(true);
  });
});

describe("check 12 — bot shares", () => {
  it("size ≤ position − SELL reserves, boundary; closing SELLs too", () => {
    const e = env();
    e.bot.positions.set("t-up", position({ shares: 10n * M }));
    place(e, { side: "SELL", size: 4n * M });
    expect(checkOrder(e, limitSell({ size: (6n * M) as never })).ok).toBe(true);
    expect(checkOrder(e, limitSell({ size: 6_010_000n as never }))).toMatchObject({
      check: "botShares",
      reason: "Insufficient shares (6 available)",
    });
    expect(check(checkOrder(e, marketSell({ size: (7n * M) as never }), "close_position"))).toBe("botShares");
  });
});

describe("check 13 — account cash", () => {
  it("real cash − Σ reserved BUY of the account's bots ≥ cost, boundary", () => {
    const e = env();
    place(e, { tokenId: "t-down", size: 10n * M }); // $5 of this bot
    e.otherBotsReserved = 10n * M;
    e.account!.realCashEffective = 20n * M;
    const i = limitBuy({ size: (10n * M) as never }); // $5 → 20 − 15 = 5
    expect(checkOrder(e, i).ok).toBe(true);
    e.account!.realCashEffective = 19_999_999n;
    expect(checkOrder(e, i)).toBe(R.accountCash);
    expect(R.accountCash.reason).toBe("Insufficient account cash (balance mismatch)");
  });
});

describe("limits", () => {
  it("compileRiskLimits parses once; exposureLimit floors the percent", () => {
    const l = compileRiskLimits({ ...RISK, maxExposurePerMarket: { type: "percent", value: "30" } });
    expect(l).toEqual({
      maxOrderUsd: 25n * M,
      maxOpenPositions: 3,
      exposureType: "ratio",
      exposureValue: 300_000n,
      schedule: null,
    });
    expect(exposureLimit(l, 100n * M)).toBe(30n * M);
    expect(exposureLimit(l, 33_333_333n)).toBe(9_999_999n);
    expect(exposureLimit(compileRiskLimits(RISK), 1n)).toBe(50n * M);
  });
});

describe("check 2a — trading schedule", () => {
  const scheduled = (schedule: unknown) => {
    const e = env();
    e.limits = compileRiskLimits({ ...RISK, schedule: schedule as TradingSchedule });
    return e;
  };

  it("blocks a BUY inside a block window; SELLs and closing SELLs pass", () => {
    const e = scheduled(MON_14_UTC);
    expect(checkOrder(e, limitBuy())).toBe(R.schedule);
    expect(checkOrder(e, marketBuy())).toBe(R.schedule);
    e.bot.positions.set("t-up", position());
    expect(checkOrder(e, limitSell()).ok).toBe(true);
    expect(checkOrder(e, marketSell(), "close_position").ok).toBe(true);
  });

  it("is exact at the boundary: blocked from 14:00:00.000, allowed from 15:00:00.000", () => {
    const e = scheduled(MON_14_UTC);
    const at = (iso: string) => {
      (e as { now: () => number }).now = () => Date.parse(iso);
      return checkOrder(e, limitBuy());
    };
    expect(at("2026-09-21T13:59:59.999Z").ok).toBe(true);
    expect(at("2026-09-21T14:00:00.000Z")).toBe(R.schedule);
    expect(at("2026-09-21T14:59:59.999Z")).toBe(R.schedule);
    expect(at("2026-09-21T15:00:00.000Z").ok).toBe(true);
  });

  it("allow mode: a BUY outside the windows is refused", () => {
    const allow: TradingSchedule = {
      mode: "allow",
      timezone: "America/New_York",
      windows: [{ days: [1, 2, 3, 4, 5], start: "09:30", end: "10:00" }],
    };
    expect(checkOrder(scheduled(allow), limitBuy())).toBe(R.schedule); // 10:13 New York
    expect(new Date(NOW).toISOString()).toBe("2026-09-21T14:13:20.000Z");
  });

  it("a stored schedule that doesn't parse fails closed with its own (not quiet) reason", () => {
    const e = scheduled({
      mode: "block",
      timezone: "Mars/Olympus",
      windows: [{ days: [1], start: "01:00", end: "02:00" }],
    });
    expect(e.limits.schedule?.invalid).toBe("Unknown timezone");
    expect(checkOrder(e, limitBuy())).toBe(R.scheduleInvalid);
    expect(R.scheduleInvalid).not.toBe(R.schedule);
    expect(check(checkOrder(scheduled({ windows: "nope" }), limitBuy()))).toBe("schedule");
  });

  it("no schedule (or null) → no check", () => {
    expect(compileRiskLimits({ ...RISK, schedule: null }).schedule).toBeNull();
    expect(compileRiskLimits(RISK).schedule).toBeNull();
    expect(checkOrder(env(), limitBuy()).ok).toBe(true);
  });
});
