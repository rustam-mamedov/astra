import { AccountSchema, isLiveAccount, isPaperAccount, type Account, type Market } from "@astra/shared";
import { describe, expect, it } from "vitest";
import {
  accountAlerts,
  accountsOfScope,
  botsOfScope,
  currentOfSeries,
  marketBehind,
  paperAccountIssues,
  parseTarget,
  scopeSwitchState,
  takerDelayHint,
} from "./paper";
import { parseScope, scopeSearch } from "./scope";

const base = {
  platform: "polymarket" as const,
  status: "connected" as const,
  realCash: "100",
  positionsValue: "0",
  realCashEffective: "100",
  unallocated: "50",
  lastSyncedAt: "2026-09-01T00:00:00.000Z",
  createdAt: "2026-09-01T00:00:00.000Z",
};

const live = (id: string, over: Partial<Account> = {}): Account =>
  ({
    ...base,
    id,
    name: id,
    kind: "live",
    walletAddress: "0x" + "a".repeat(40),
    walletType: "GNOSIS_SAFE",
    signerAddress: "0x" + "b".repeat(40),
    credentialsMasked: { privateKey: "••••", relayerApiKey: "••••" },
    approvalsOk: true,
    ...over,
  }) as Account;

const paper = (id: string, over: Partial<Account> = {}): Account =>
  ({ ...base, id, name: id, kind: "paper", deposited: "100", withdrawn: "0", ...over }) as Account;

describe("Account union", () => {
  it("parses both kinds and narrows with the guards", () => {
    const l = AccountSchema.parse(live("l1"));
    const p = AccountSchema.parse(paper("p1"));
    expect(isLiveAccount(l) && l.approvalsOk).toBe(true);
    expect(isPaperAccount(p) && p.deposited).toBe("100");
    expect(isPaperAccount(l)).toBe(false);
    expect(isLiveAccount(undefined)).toBe(false);
  });

  it("rejects a paper account without its virtual totals and an unknown kind", () => {
    const { deposited: _d, ...noDeposited } = paper("p1") as Account & { deposited: string };
    expect(AccountSchema.safeParse(noDeposited).success).toBe(false);
    expect(AccountSchema.safeParse({ ...paper("p1"), kind: "demo" }).success).toBe(false);
  });

  it("strips live-only fields from a paper account", () => {
    const parsed = AccountSchema.parse({ ...paper("p1"), walletAddress: "0xabc" });
    expect("walletAddress" in parsed).toBe(false);
  });
});

describe("scope filters", () => {
  const accounts = [live("l1"), live("l2", { deleted: true }), paper("p1"), paper("p2", { deleted: true })];
  const bots = [
    { id: "b1", mode: "live" as const },
    { id: "b2", mode: "paper" as const },
  ];

  it("never mixes modes and drops deleted accounts", () => {
    expect(accountsOfScope(accounts, "live").map((a) => a.id)).toEqual(["l1"]);
    expect(accountsOfScope(accounts, "paper").map((a) => a.id)).toEqual(["p1"]);
    expect(botsOfScope(bots, "paper").map((b) => b.id)).toEqual(["b2"]);
    expect(botsOfScope(bots, "live").map((b) => b.id)).toEqual(["b1"]);
  });
});

describe("sidebar / attention alerts are live-only", () => {
  const accounts = [
    live("l-ok"),
    live("l-err", { status: "error" }),
    live("l-gone", { status: "error", deleted: true }),
    paper("p-err", { status: "error" }),
    paper("p-mismatch", { status: "balance_mismatch" }),
  ];

  it("counts only live accounts that need attention", () => {
    expect(accountAlerts(accounts).map((a) => a.id)).toEqual(["l-err"]);
  });

  it("reports paper problems separately, and none while paper trading is off", () => {
    expect(paperAccountIssues(accounts, true).map((a) => a.id)).toEqual(["p-err", "p-mismatch"]);
    expect(paperAccountIssues(accounts, false)).toEqual([]);
  });
});

describe("Live | Paper switch", () => {
  it("is on while paper is enabled; when off it shows only with paper data", () => {
    expect(scopeSwitchState(true, false)).toBe("on");
    expect(scopeSwitchState(true, true)).toBe("on");
    expect(scopeSwitchState(false, true)).toBe("off");
    expect(scopeSwitchState(false, false)).toBe("hidden");
  });
});

describe("URL params", () => {
  it("parses ?scope= strictly: only `paper` is paper", () => {
    expect(parseScope("paper")).toBe("paper");
    expect(parseScope("live")).toBe("live");
    expect(parseScope(null)).toBe("live");
    expect(parseScope("PAPER")).toBe("live");
    expect(parseScope("all")).toBe("live");
  });

  it("writes ?scope= only for paper", () => {
    expect(scopeSearch("paper")).toBe("?scope=paper");
    expect(scopeSearch("live")).toBe("");
  });

  it("parses the wizard ?target=", () => {
    expect(parseTarget("live")).toBe("live");
    expect(parseTarget("paper")).toBe("paper");
    expect(parseTarget(null)).toBeUndefined();
    expect(parseTarget("demo")).toBeUndefined();
  });
});

describe("per-market taker delay", () => {
  const market = (id: string, over: Partial<Market> = {}): Market => ({
    id,
    title: id,
    category: "Crypto",
    outcomes: ["Up", "Down"],
    prices: {},
    endDate: "2026-09-28T12:00:00.000Z",
    status: "open",
    tickSize: "0.01",
    minOrderSize: "5",
    ...over,
  });

  it("hint only when a market has a delay; a range when they differ; seconds from 1 s", () => {
    expect(takerDelayHint([])).toBeUndefined();
    expect(takerDelayHint([undefined, 0])).toBeUndefined();
    expect(takerDelayHint([150, undefined])).toBe("~150 ms taker delay");
    expect(takerDelayHint([3000])).toBe("~3 s taker delay");
    expect(takerDelayHint([3000, 150, 1500])).toBe("~150 ms–3 s taker delay");
  });

  it("resolves a series id to its current market", () => {
    const markets = [
      market("old", { seriesId: "s1", status: "resolved", endDate: "2026-09-28T11:45:00.000Z" }),
      market("next", { seriesId: "s1", endDate: "2026-09-28T12:15:00.000Z" }),
      market("now", { seriesId: "s1", endDate: "2026-09-28T12:00:00.000Z", takerDelayMs: 150 }),
      market("game", { category: "Sports", takerDelayMs: 3000 }),
    ];
    expect(marketBehind("s1", markets)?.id).toBe("now");
    expect(marketBehind("game", markets)?.takerDelayMs).toBe(3000);
    expect(marketBehind("missing", markets)).toBeUndefined();
    expect(currentOfSeries("s1", markets.slice(0, 1))?.id).toBe("old");
  });
});
