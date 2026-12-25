import { afterEach, describe, expect, it } from "vitest";
import { TICK_MICROS } from "../venues/polymarket/amounts.js";
import type { ClobClient } from "../venues/polymarket/clob.js";
import type { SignedOrder } from "../venues/types.js";
import { CHEAP } from "../../test/fakes/probe-kit.js";
import { startProbeVenue, type ProbeVenue } from "../../test/fakes/probe-services.js";
import { ProbeServices, type AccountServices } from "./context.js";
import { loadProbeCredentials, resolveEndpoints } from "./env.js";
import {
  feeFitsAllowance,
  LeftoverOrdersError,
  maxFeePerShareMicros,
  ProbeAbort,
  ProbeGuard,
  RiskRefused,
  worstCash,
} from "./guard.js";
import { limitOrder, type LimitSpec, type ProbeMarket } from "./markets.js";
import { Scrubber } from "./result.js";

/** Safety harness against FakeClob with test keys: preflight aborts, budget, lost responses, leftovers. */

const MARKET: ProbeMarket = {
  conditionId: CHEAP.conditionId,
  slug: null,
  question: null,
  tokens: [...CHEAP.tokens],
  negRisk: false,
  tickSize: "0.01",
  tick: TICK_MICROS["0.01"],
  mos: 5_000_000n,
  gammaMinSize: null,
  feeRate: 70_000n,
  feeExponent: 1,
  gamma: null,
};
const TOKEN = CHEAP.tokens[0];
/** Rests far below the bid: $0.05 notional. */
const FAR: LimitSpec = { side: "BUY", price: 10_000n, size: 5_000_000n, postOnly: true };

interface Kit {
  v: ProbeVenue;
  services: ProbeServices;
  account: AccountServices;
  guard: ProbeGuard;
  logs: string[];
  sign(s?: Partial<LimitSpec>): Promise<SignedOrder>;
  posts(): number;
  deletes(): string[];
}

let v: ProbeVenue | null = null;
let services: ProbeServices | null = null;
afterEach(async () => {
  await services?.close();
  await v?.close();
  v = null;
  services = null;
});

async function kit(o: { maxRiskMicros?: bigint } = {}): Promise<Kit> {
  v = await startProbeVenue({ rules: { minSize: "shares", matching: true, balances: true } });
  v.addMarket(structuredClone(CHEAP));
  const endpoints = resolveEndpoints(
    {},
    {
      clob: v.endpoints.clob,
      gamma: v.endpoints.gamma,
      data: v.endpoints.data,
      relayer: v.endpoints.relayer,
      ws: v.endpoints.ws,
      geoblock: v.endpoints.geoblock,
    },
  );
  services = new ProbeServices(endpoints, loadProbeCredentials(v.env), new Scrubber());
  const account = await services.account();
  const logs: string[] = [];
  const s = services;
  const guard = new ProbeGuard({
    clob: account.clob,
    auth: account.auth,
    wallet: account.wallet.wallet,
    geoblock: () => s.geoblock(),
    maxRiskMicros: o.maxRiskMicros,
    log: (l) => logs.push(l),
  });
  const x = v;
  return {
    v: x,
    services: s,
    account,
    guard,
    logs,
    sign: (spec = {}) => limitOrder(account.signer, s.clock, MARKET, TOKEN, { ...FAR, ...spec }),
    posts: () =>
      x.clob.requests.filter((r) => r.method === "POST" && (r.path === "/order" || r.path === "/orders")).length,
    deletes: () => x.clob.requests.filter((r) => r.method === "DELETE").map((r) => r.path),
  };
}

const abortOf = async (p: Promise<unknown>): Promise<ProbeAbort> => {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ProbeAbort);
  return err as ProbeAbort;
};

describe("ProbeGuard preflight", () => {
  it("passes on a clean wallet with cash ≥ $5", async () => {
    const k = await kit();
    expect(await k.guard.preflight()).toEqual({
      geoblock: { blocked: false, country: "ZZ", region: "00" },
      closedOnly: false,
      cash: "20",
      openOrders: 0,
    });
  });

  it("a foreign open order aborts without placing anything and is left untouched", async () => {
    const k = await kit();
    const foreign = await k.sign();
    expect((await k.account.clob.postOrders(k.account.auth, [foreign]))[0]!.ok).toBe(true); // the owner's order
    const before = k.posts();
    const e = await abortOf(k.guard.preflight());
    expect(e).toMatchObject({ status: "BLOCKED", reason: "foreign_orders" });
    await expect(k.guard.submit([await k.sign({ price: 20_000n })])).rejects.toBeInstanceOf(RiskRefused);
    expect(k.posts()).toBe(before);
    await expect(k.guard.cancel([foreign.orderHash])).rejects.toThrow(/not placed by this probe/);
    const report = await k.guard.cleanup();
    expect(report.foreign).toEqual([foreign.orderHash]);
    expect(k.deletes()).toEqual([]);
    expect(k.v.clob.orders.get(foreign.orderHash.toLowerCase())!.status).toBe("LIVE");
    expect(k.v.clob.forbiddenCalls).toEqual([]);
  });

  it("cash below $5 → BLOCKED", async () => {
    const k = await kit();
    k.v.setCash("4.99");
    const e = await abortOf(k.guard.preflight());
    expect(e).toMatchObject({ status: "BLOCKED", reason: "cash" });
    expect(e.message).toContain("4.99");
  });

  it("geoblocked, close-only country or close-only account → abort", async () => {
    const k = await kit();
    k.v.services.geoblock = { blocked: true, country: "XX", region: "", ip: "203.0.113.7" };
    expect(await abortOf(k.guard.preflight())).toMatchObject({ status: "BLOCKED", reason: "geoblock" });
    k.v.services.geoblock = { blocked: false, country: "US", region: "", ip: "203.0.113.7" };
    expect(await abortOf(k.guard.preflight())).toMatchObject({ status: "BLOCKED", reason: "geoblock" });
    k.v.services.geoblock = { blocked: false, country: "ZZ", region: "00", ip: "203.0.113.7" };
    k.v.clob.closedOnly = true;
    expect(await abortOf(k.guard.preflight())).toMatchObject({ status: "BLOCKED", reason: "closed_only" });
    expect(k.posts()).toBe(0);
  });

  it("no order before preflight", async () => {
    const k = await kit();
    await expect(k.guard.submit([await k.sign()])).rejects.toThrow(/preflight/);
    expect(k.posts()).toBe(0);
  });
});

describe("ProbeGuard budget", () => {
  it("the limit itself must be in (0, $5]", () => {
    const base = {
      clob: null as never,
      auth: null as never,
      wallet: "0x0000000000000000000000000000000000000001" as const,
      geoblock: null as never,
    };
    expect(() => new ProbeGuard({ ...base, maxRiskMicros: 5_000_001n })).toThrow(RiskRefused);
    expect(() => new ProbeGuard({ ...base, maxRiskMicros: 0n })).toThrow(RiskRefused);
  });

  it("refuses an order over the budget without sending it; the budget is cumulative", async () => {
    const k = await kit({ maxRiskMicros: 1_000_000n });
    await k.guard.preflight();
    // 10 shares at $0.15, not post-only: $1.50 + fee allowance.
    await expect(
      k.guard.submit([await k.sign({ price: 150_000n, size: 10_000_000n, postOnly: false })]),
    ).rejects.toThrow(/Risk budget exceeded/);
    expect(k.posts()).toBe(0);
    const a = await k.sign({ price: 100_000n, size: 5_000_000n }); // $0.50 post-only, rests at the bid
    await k.guard.submit([a]);
    expect(k.guard.committed()).toBe(500_000n);
    await expect(k.guard.submit([await k.sign({ price: 90_000n, size: 6_000_000n })])).rejects.toBeInstanceOf(
      RiskRefused,
    ); // + $0.54
    expect(k.posts()).toBe(1);
    await k.guard.cleanup();
  });

  it("a taker BUY counts a fee allowance; a SELL needs inventory the probe holds", async () => {
    expect(worstCash({ side: "BUY", makerAmount: 750_000n, takerAmount: 5_000_000n, postOnly: false })).toBe(850_000n);
    expect(worstCash({ side: "BUY", makerAmount: 750_000n, takerAmount: 5_000_000n, postOnly: true })).toBe(750_000n);
    const k = await kit();
    await k.guard.preflight();
    k.v.setShares(TOKEN, "10");
    const sell = await k.sign({ side: "SELL", price: 990_000n, size: 5_000_000n, postOnly: true });
    await expect(k.guard.submit([sell])).rejects.toThrow(/exceeds the 0 held/); // the wallet's shares are not the probe's
    k.guard.addInventory(TOKEN, 5_000_000n);
    await k.guard.submit([sell]);
    await expect(
      k.guard.submit([await k.sign({ side: "SELL", price: 980_000n, size: 5_000_000n, postOnly: true })]),
    ).rejects.toThrow(/exceeds the 0 held/);
    await k.guard.cleanup();
  });
});

describe("ProbeGuard cleanup", () => {
  it("a lost POST response is cancelled by its hash", async () => {
    const k = await kit();
    await k.guard.preflight();
    const o = await k.sign();
    k.v.clob.fail("POST /order", { accept: true, destroy: true });
    await expect(k.guard.submit([o])).rejects.toMatchObject({ kind: "network" });
    expect(k.v.clob.orders.get(o.orderHash.toLowerCase())!.status).toBe("LIVE"); // the venue took it
    expect(k.guard.tracked.get(o.orderHash.toLowerCase())!.state).toBe("unknown");
    const report = await k.guard.cleanup();
    expect(report.cancelled).toEqual([o.orderHash]);
    expect(report.leftovers).toEqual([]);
    expect(k.v.clob.orders.get(o.orderHash.toLowerCase())!.status).toBe("CANCELED");
    expect(k.deletes()).toEqual(["/order"]);
    expect(k.v.clob.forbiddenCalls).toEqual([]);
  });

  it("cancels only its own orders, several ids by id", async () => {
    const k = await kit();
    const foreign = await k.sign({ price: 20_000n });
    await k.guard.preflight();
    const ours = [await k.sign(), await k.sign({ price: 30_000n })];
    await k.guard.submit(ours);
    await k.account.clob.postOrders(k.account.auth, [foreign]); // the owner places one mid-run
    const report = await k.guard.cleanup();
    expect(report.cancelled.sort()).toEqual(ours.map((o) => o.orderHash).sort());
    expect(report.foreign).toEqual([foreign.orderHash]);
    expect(k.v.clob.orders.get(foreign.orderHash.toLowerCase())!.status).toBe("LIVE");
    expect(k.logs.join("\n")).toContain("foreign open order(s) left untouched");
    expect(k.v.clob.forbiddenCalls).toEqual([]);
  });

  it("orders that survive cleanup → LeftoverOrdersError with their ids", async () => {
    const k = await kit();
    await k.guard.preflight();
    const o = await k.sign();
    await k.guard.submit([o]);
    k.v.clob.fail("DELETE /order", { status: 500, body: { error: "internal" } }, 10);
    const err = await k.guard.cleanup().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(LeftoverOrdersError);
    expect((err as LeftoverOrdersError).ids).toEqual([o.orderHash]);
    expect(k.logs.join("\n")).toContain("still open after cleanup");
    // Idempotent: a second caller (signal handler) shares the same outcome.
    await expect(k.guard.cleanup()).rejects.toBeInstanceOf(LeftoverOrdersError);
  });

  it("reconcile settles a cancelled order at what it actually spent", async () => {
    const k = await kit();
    await k.guard.preflight();
    const o = await k.sign({ price: 100_000n, size: 10_000_000n }); // $1.00 worst
    await k.guard.submit([o]);
    k.v.clob.fill(o.orderHash, "4");
    await k.guard.cleanup();
    expect(k.guard.committed()).toBe(1_000_000n);
    await k.guard.reconcile();
    expect(k.guard.committed()).toBe(400_000n);
    expect(k.guard.held(TOKEN)).toBe(4_000_000n);
  });

  it("reconcile counts a taker fill rounded up plus the fee allowance", async () => {
    const k = await kit();
    await k.guard.preflight();
    const o = await k.sign({ price: 100_000n, size: 10_000_000n, postOnly: false });
    await k.guard.submit([o]);
    k.v.clob.fill(o.orderHash, "4");
    await k.guard.cleanup();
    await k.guard.reconcile();
    expect(k.guard.committed()).toBe(400_000n + 80_000n); // $0.40 + 2 % of 4 shares
  });

  it("an unknown order the venue does not return keeps its worst case and stays in cleanup", async () => {
    const k = await kit();
    await k.guard.preflight();
    const o = await k.sign({ price: 100_000n, size: 10_000_000n });
    k.v.clob.fail("POST /order", { destroy: true }); // lost before the venue saw it
    await expect(k.guard.submit([o])).rejects.toMatchObject({ kind: "network" });
    await k.guard.reconcile();
    expect(k.guard.tracked.get(o.orderHash.toLowerCase())!.state).toBe("unknown");
    expect(k.guard.committed()).toBe(1_000_000n);
    const report = await k.guard.cleanup();
    expect(report.leftovers).toEqual([]);
    expect(k.deletes()).toEqual(["/order"]); // still cancelled by its hash
  });

  it("a cancelled order the venue no longer returns counts at its worst case", async () => {
    const k = await kit();
    await k.guard.preflight();
    const o = await k.sign({ price: 100_000n, size: 10_000_000n, postOnly: false });
    await k.guard.submit([o]);
    await k.guard.cleanup();
    k.v.clob.orders.delete(o.orderHash.toLowerCase());
    await k.guard.reconcile();
    expect(k.guard.committed()).toBe(
      worstCash({ side: "BUY", makerAmount: o.makerAmount, takerAmount: o.takerAmount, postOnly: false }),
    );
  });

  it("a cancelled SELL the venue no longer returns counts as sold", async () => {
    const k = await kit();
    await k.guard.preflight();
    k.v.setShares(TOKEN, "10");
    k.guard.addInventory(TOKEN, 10_000_000n);
    const o = await k.sign({ side: "SELL", price: 990_000n, size: 5_000_000n, postOnly: true });
    await k.guard.submit([o]);
    await k.guard.cleanup();
    k.v.clob.orders.delete(o.orderHash.toLowerCase());
    await k.guard.reconcile();
    expect(k.guard.held(TOKEN)).toBe(5_000_000n);
  });
});

describe("ProbeGuard partial fills and statuses", () => {
  it("a GTC reported matched in part stays open at its worst case until reconcile settles it", async () => {
    const k = await kit();
    await k.guard.preflight();
    const o = await k.sign({ price: 100_000n, size: 10_000_000n }); // $1.00 worst
    const clob = {
      postOrders: async (a: typeof k.account.auth, os: readonly SignedOrder[]) => {
        const r = await k.account.clob.postOrders(a, os);
        k.v.clob.fill(o.orderHash, "4"); // 4 of 10 shares match, the rest rests
        return r.map((x) => ({ ...x, status: "matched" as const, makingAmount: 400_000n, takingAmount: 4_000_000n }));
      },
    } as unknown as ClobClient;
    await k.guard.submit([o], { clob });
    expect(k.guard.tracked.get(o.orderHash.toLowerCase())!.state).toBe("live");
    expect(k.guard.committed()).toBe(1_000_000n);
    expect(k.guard.held(TOKEN)).toBe(0n);
    await k.guard.cleanup();
    await k.guard.reconcile();
    expect(k.guard.committed()).toBe(400_000n);
    expect(k.guard.held(TOKEN)).toBe(4_000_000n); // counted once
  });

  it("a status the parser does not know settles nothing", async () => {
    const k = await kit();
    await k.guard.preflight();
    const o = await k.sign({ price: 100_000n, size: 10_000_000n });
    await k.guard.submit([o]);
    k.v.clob.orders.get(o.orderHash.toLowerCase())!.status = "ORDER_STATUS_SOMETHING_NEW" as never;
    await k.guard.reconcile();
    expect(k.guard.tracked.get(o.orderHash.toLowerCase())!.state).toBe("live");
    expect(k.guard.committed()).toBe(1_000_000n);
    k.v.clob.orders.get(o.orderHash.toLowerCase())!.status = "LIVE";
    await k.guard.cleanup();
  });

  it("a filled SELL leaves the inventory once, not also as committed shares", async () => {
    const k = await kit();
    await k.guard.preflight();
    k.v.setShares(TOKEN, "10");
    k.guard.addInventory(TOKEN, 10_000_000n);
    const sell = await k.sign({ side: "SELL", price: 990_000n, size: 5_000_000n, postOnly: true });
    await k.guard.submit([sell]);
    k.v.clob.fill(sell.orderHash, "5");
    await k.guard.reconcile();
    expect(k.guard.held(TOKEN)).toBe(5_000_000n);
    await k.guard.submit([await k.sign({ side: "SELL", price: 980_000n, size: 5_000_000n, postOnly: true })]);
    await expect(
      k.guard.submit([await k.sign({ side: "SELL", price: 970_000n, size: 5_000_000n, postOnly: true })]),
    ).rejects.toThrow(/exceeds the 0 held/);
    await k.guard.cleanup();
  });
});

describe("ProbeGuard late commit", () => {
  it("an order that goes live only after cleanup is cancelled by id and reported", async () => {
    const k = await kit();
    await k.guard.preflight();
    const o = await k.sign({ price: 100_000n, size: 10_000_000n });
    k.v.clob.fail("POST /order", { destroy: true }); // lost before the venue saw it
    await expect(k.guard.submit([o])).rejects.toMatchObject({ kind: "network" });
    expect((await k.guard.cleanup()).leftovers).toEqual([]);
    await k.account.clob.postOrders(k.account.auth, [o]); // async commit lands after cleanup listed the orders
    await k.guard.reconcile();
    expect(await k.guard.cancelLate()).toEqual([o.orderHash]);
    expect(k.v.clob.orders.get(o.orderHash.toLowerCase())!.status).toBe("CANCELED");
    expect(k.logs.join("\n")).toContain("went live after cleanup");
    expect(await k.guard.cancelLate()).toEqual([]);
    expect(k.v.clob.forbiddenCalls).toEqual([]);
  });
});

describe("fee allowance bound", () => {
  it("covers crypto (0.07, exponent 1) and refuses schedules it cannot bound", () => {
    expect(maxFeePerShareMicros(70_000n, 1)).toBe(17_500n);
    expect(feeFitsAllowance(70_000n, 1)).toBe(true);
    expect(feeFitsAllowance(80_000n, 1)).toBe(true);
    expect(feeFitsAllowance(80_004n, 1)).toBe(false);
    expect(feeFitsAllowance(70_000n, 0)).toBe(false);
    expect(feeFitsAllowance(0n, 0)).toBe(true);
    expect(feeFitsAllowance(10_000n, -1)).toBe(false); // fee unbounded near p = 0 or 1
  });
});
