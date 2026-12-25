import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { getActionAvailability, isStopLossBreached, stopLossThreshold } from "./actions.js";
import { CreateBotInputSchema, CreatePaperAccountInputSchema, PAPER_INITIAL_DEFAULT, paperAmountError } from "./api.js";
import { formatDec } from "./decimal.js";
import {
  AccountSchema,
  BotRiskSchema,
  isLiveAccount,
  isPaperAccount,
  type Account,
  type Bot,
  type BotMetrics,
} from "./entities.js";
import { API_ERROR_CODES, API_ERROR_STATUS, ROUTES, buildPath } from "./http.js";
import { buildParamsSchema, formatParamValue, StrategyParamSchema, type StrategyParam } from "./strategy.js";

const metrics = (m: Partial<BotMetrics> = {}): BotMetrics => ({
  capital: "100",
  peakCapital: "100",
  cash: "100",
  reserved: "0",
  freeCash: "100",
  pendingRedemption: "0",
  positionsValue: "0",
  equity: "100",
  realizedPnl: "0",
  unrealizedPnl: "0",
  totalPnl: "0",
  roi: "0",
  maxDrawdownUsd: "0",
  maxDrawdownPct: "0",
  winRate: "0",
  tradesCount: 0,
  closedPositionsCount: 0,
  avgTradePnl: "0",
  feesPaid: "0",
  pnlToday: "0",
  openPositions: 0,
  awaitingResolution: 0,
  openOrders: 0,
  ...m,
});

const bot = (over: Partial<Bot> = {}, m: Partial<BotMetrics> = {}): Bot => ({
  id: "b1",
  name: "Bot",
  accountId: "a1",
  strategyId: "s",
  strategyVersion: "1.0.0",
  mode: "live",
  marketIds: [],
  params: {},
  risk: {
    stopLoss: { type: "percent", value: "20", action: "pause" },
    maxOrderUsd: "10",
    maxOpenPositions: 3,
    maxExposurePerMarket: { type: "percent", value: "50" },
  },
  status: "idle",
  archived: false,
  metrics: metrics(m),
  createdAt: "2026-01-01T00:00:00Z",
  runtimeSec: 0,
  ...over,
});

const account: Account = {
  id: "a1",
  name: "Main",
  platform: "polymarket",
  kind: "live",
  walletAddress: "0x0000000000000000000000000000000000000001",
  walletType: "DEPOSIT_WALLET",
  signerAddress: "0x0000000000000000000000000000000000000002",
  credentialsMasked: { privateKey: "••••", relayerApiKey: "••••" },
  approvalsOk: true,
  status: "connected",
  realCash: "100",
  positionsValue: "0",
  realCashEffective: "100",
  unallocated: "0",
  lastSyncedAt: "2026-01-01T00:00:00Z",
  createdAt: "2026-01-01T00:00:00Z",
};

describe("stop-loss (exact, no epsilons)", () => {
  it("percent: fires exactly at −X% of peak capital", () => {
    expect(isStopLossBreached(bot({}, { totalPnl: "-20", peakCapital: "100" }))).toBe(true);
    expect(isStopLossBreached(bot({}, { totalPnl: "-19.999999", peakCapital: "100" }))).toBe(false);
    expect(stopLossThreshold(bot({}, { peakCapital: "100" }))).toBe("-20");
  });

  it("percent with 4 decimals", () => {
    const b = (pnl: string) =>
      bot(
        { risk: { ...bot().risk, stopLoss: { type: "percent", value: "12.3456", action: "pause" } } },
        {
          totalPnl: pnl,
          peakCapital: "3",
        },
      );
    // 12.3456% × 3 = 0.370368 exactly
    expect(isStopLossBreached(b("-0.370368"))).toBe(true);
    expect(isStopLossBreached(b("-0.370367"))).toBe(false);
  });

  it("usd", () => {
    const b = (pnl: string) =>
      bot(
        { risk: { ...bot().risk, stopLoss: { type: "usd", value: "5.5", action: "stop_close" } } },
        { totalPnl: pnl },
      );
    expect(isStopLossBreached(b("-5.5"))).toBe(true);
    expect(isStopLossBreached(b("-5.499999"))).toBe(false);
    expect(stopLossThreshold(b("0"))).toBe("-5.5");
  });

  it("off: never breached, no threshold", () => {
    const off = bot({ risk: { ...bot().risk, stopLoss: null } }, { totalPnl: "-1000", peakCapital: "100" });
    expect(isStopLossBreached(off)).toBe(false);
    expect(stopLossThreshold(off)).toBeNull();
  });

  it("off is `null`, and the key stays required", () => {
    const { stopLoss: _, ...rest } = bot().risk;
    expect(BotRiskSchema.safeParse({ ...rest, stopLoss: null }).success).toBe(true);
    expect(BotRiskSchema.safeParse(rest).success).toBe(false);
  });

  it("matches the integer formula for random inputs (property)", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 12n), max: 10n ** 12n }),
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fc.bigInt({ min: 1n, max: 1_000_000n }),
        (pnl, peak, x4) => {
          const b = bot(
            { risk: { ...bot().risk, stopLoss: { type: "percent", value: formatDec(x4, 4), action: "pause" } } },
            { totalPnl: formatDec(pnl), peakCapital: formatDec(peak) },
          );
          // total_pnl × 100 ≤ −X × peak, all scaled to integers
          return isStopLossBreached(b) === pnl * 100n * 10_000n <= -x4 * peak;
        },
      ),
    );
  });
});

describe("getActionAvailability", () => {
  const ctx = (b: Bot, openPositions = 0) => ({ bot: b, account, openPositions, stopLossBreached: false });

  it("start needs cash or positions — no epsilon", () => {
    expect(getActionAvailability("start", ctx(bot({}, { cash: "0" }))).enabled).toBe(false);
    expect(getActionAvailability("start", ctx(bot({}, { cash: "0.000001" }))).enabled).toBe(true);
    expect(getActionAvailability("start", ctx(bot({}, { cash: "0" }), 1)).enabled).toBe(true);
  });

  it("archive is blocked while redemption is pending", () => {
    const a = getActionAvailability("archive", ctx(bot({ status: "stopped" }, { pendingRedemption: "1.5" })));
    expect(a).toEqual({ enabled: false, reason: "Waiting for redemption of resolved positions" });
    expect(getActionAvailability("archive", ctx(bot({ status: "stopped" }))).enabled).toBe(true);
  });

  it("exchange actions need a tradable account", () => {
    const err = {
      bot: bot(),
      account: { ...account, status: "error" as const },
      openPositions: 0,
      stopLossBreached: false,
    };
    expect(getActionAvailability("start", err)).toEqual({ enabled: false, reason: "Account is in Error state" });
    expect(getActionAvailability("start", ctx(bot())).enabled).toBe(true);
  });

  it("kill switch needs confirmation", () => {
    expect(getActionAvailability("start", ctx(bot()), true)).toEqual({ enabled: true, needsKillSwitchConfirm: true });
  });
});

describe("schemas", () => {
  it("risk: percent ≤ 4 decimals, usd ≤ 6, both > 0", () => {
    const base = bot().risk;
    expect(BotRiskSchema.safeParse(base).success).toBe(true);
    expect(
      BotRiskSchema.safeParse({ ...base, stopLoss: { type: "percent", value: "12.34567", action: "pause" } }).success,
    ).toBe(false);
    expect(
      BotRiskSchema.safeParse({ ...base, stopLoss: { type: "usd", value: "12.345678", action: "pause" } }).success,
    ).toBe(true);
    expect(BotRiskSchema.safeParse({ ...base, stopLoss: { type: "usd", value: "0", action: "pause" } }).success).toBe(
      false,
    );
    expect(BotRiskSchema.safeParse({ ...base, maxOrderUsd: "0" }).success).toBe(false);
    expect(BotRiskSchema.safeParse({ ...base, maxOrderUsd: 10 }).success).toBe(false);
  });

  it("create bot: initialBudget is a positive Dec string", () => {
    const input = { name: "x", accountId: "a", strategyId: "s", marketIds: [], params: {}, risk: bot().risk };
    expect(CreateBotInputSchema.safeParse({ ...input, initialBudget: "25.5" }).success).toBe(true);
    expect(CreateBotInputSchema.safeParse({ ...input, initialBudget: "0" }).success).toBe(false);
    expect(CreateBotInputSchema.safeParse({ ...input, initialBudget: "1e3" }).success).toBe(false);
    expect(CreateBotInputSchema.safeParse({ ...input, initialBudget: 25 }).success).toBe(false);
  });

  it("strategy params: Dec strings for money-like types, numbers for integers", () => {
    const params: StrategyParam[] = [
      { key: "edge", label: "Edge", type: "price", default: "0.02", min: "0.01", max: "0.2" },
      { key: "size", label: "Size", type: "usd", default: "5" },
      { key: "pct", label: "Pct", type: "percent", default: "10", max: "100" },
      { key: "n", label: "N", type: "integer", default: 3, min: 1, max: 10 },
      { key: "on", label: "On", type: "boolean", default: true },
      { key: "mode", label: "Mode", type: "enum", default: "a", options: [{ value: "a", label: "A" }] },
    ];
    for (const p of params) expect(StrategyParamSchema.safeParse(p).success).toBe(true);
    const s = buildParamsSchema(params);
    const ok = { edge: "0.05", size: "5", pct: "12.5", n: 3, on: false, mode: "a" };
    expect(s.safeParse(ok).success).toBe(true);
    expect(s.safeParse({ ...ok, edge: "0.005" }).success).toBe(false);
    expect(s.safeParse({ ...ok, edge: 0.05 }).success).toBe(false);
    expect(s.safeParse({ ...ok, size: "0" }).success).toBe(false);
    expect(s.safeParse({ ...ok, pct: "12.34567" }).success).toBe(false);
    expect(s.safeParse({ ...ok, n: 3.5 }).success).toBe(false);
    expect(formatParamValue(params[0]!, "0.625")).toBe("62.5¢");
    expect(formatParamValue(params[1]!, "1234.5")).toBe("$1,234.50");
    expect(formatParamValue(params[2]!, "12.5")).toBe("12.5%");
  });
});

describe("http contract", () => {
  it("every error code has an HTTP status", () => {
    for (const c of API_ERROR_CODES) expect(API_ERROR_STATUS[c]).toBeGreaterThanOrEqual(400);
  });

  it("routes are unique", () => {
    const keys = Object.values(ROUTES).map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("buildPath", () => {
    expect(buildPath(ROUTES["bots.closePosition"].path, { id: "b 1", positionId: "p/2" })).toBe(
      "/bots/b%201/positions/p%2F2/close",
    );
    expect(buildPath("/markets", {}, { ids: ["a", "b"], strategyId: undefined, limit: 10 })).toBe(
      "/markets?ids=a%2Cb&limit=10",
    );
    expect(buildPath("/markets", {}, { ids: [] })).toBe("/markets");
    expect(() => buildPath("/bots/:id", {})).toThrow();
  });
});

describe("account union", () => {
  const paper = {
    id: "p1",
    name: "Paper",
    platform: "polymarket",
    kind: "paper",
    status: "connected",
    realCash: "10000",
    positionsValue: "0",
    realCashEffective: "10000",
    unallocated: "9000",
    deposited: "10000",
    withdrawn: "0",
    lastSyncedAt: "2026-01-01T00:00:00Z",
    createdAt: "2026-01-01T00:00:00Z",
  };

  it("parses both kinds and requires `kind`", () => {
    expect(AccountSchema.parse(account).kind).toBe("live");
    const p = AccountSchema.parse(paper);
    expect(isPaperAccount(p) && p.deposited).toBe("10000");
    expect(isLiveAccount(p)).toBe(false);
    const { kind: _, ...noKind } = account;
    expect(AccountSchema.safeParse(noKind).success).toBe(false);
  });

  it("a paper account never carries wallet fields; a live one needs them", () => {
    const leaked = AccountSchema.parse({ ...paper, walletAddress: "0x1", credentialsMasked: { privateKey: "x" } });
    expect(leaked).not.toHaveProperty("walletAddress");
    expect(leaked).not.toHaveProperty("credentialsMasked");
    expect(AccountSchema.safeParse({ ...paper, kind: "live" }).success).toBe(false);
    expect(AccountSchema.safeParse({ ...account, kind: "paper" }).success).toBe(false);
  });

  it("paper amount ranges", () => {
    expect(paperAmountError(PAPER_INITIAL_DEFAULT, "initial")).toBeUndefined();
    expect(paperAmountError("1", "initial")).toBeUndefined();
    expect(paperAmountError("0.99", "initial")).toBe("Starting balance must be between $1 and $10,000,000");
    expect(paperAmountError("10000000.000001", "initial")).toBeDefined();
    expect(paperAmountError("0.01", "transfer")).toBeUndefined();
    expect(paperAmountError("0.009", "transfer")).toBe("Amount must be between $0.01 and $10,000,000");
    expect(paperAmountError("abc", "transfer")).toBeUndefined();
    expect(CreatePaperAccountInputSchema.safeParse({ name: "P", initialBalance: "0" }).success).toBe(false);
  });
});
