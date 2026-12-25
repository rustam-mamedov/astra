import { afterEach, describe, expect, it } from "vitest";
import { CHEAP, fakeOnchain, runCli, wireMarketWs } from "../../test/fakes/probe-kit.js";
import { startProbeVenue, type ProbeVenue } from "../../test/fakes/probe-services.js";
import type { FakeMarket, FakeVenueRules } from "../../test/fakes/fake-clob.js";

/**
 * End-to-end dry-runs of every probe through the CLI runner against the local fakes: FakeClob
 * with venue rules, Gamma / Relayer / geoblock / Data fakes and a market-WS server. Test keys only.
 */

const RULES: FakeVenueRules = {
  minSize: "shares",
  minMarketableBuyUsd: 1_000_000n,
  marketBuyDecimals: true,
  matching: true,
  balances: true,
  maxOrderAgeSec: 600,
};

let v: ProbeVenue | null = null;
afterEach(async () => {
  await v?.close();
  v = null;
});

async function venue(rules: FakeVenueRules = RULES, cash = "20"): Promise<ProbeVenue> {
  v = await startProbeVenue({ rules, cash });
  v.addMarket(structuredClone(CHEAP));
  wireMarketWs(v);
  return v;
}

const liveOrders = (x: ProbeVenue) => [...x.clob.orders.values()].filter((o) => o.status === "LIVE");

describe("probe dry-runs", () => {
  it("latency: measures TCP, HTTP and WS and writes a table", async () => {
    const x = await venue();
    const r = await runCli(x, ["latency"]);
    expect(r.code).toBe(0);
    const res = r.results[0]!;
    expect(res.probe).toBe("latency");
    expect(res.status).toBe("PASS");
    expect(res.observations.table).toContain("HTTP GET /time, keep-alive");
    expect((res.observations.http as { keepAlive: { n: number } }).keepAlive.n).toBe(5);
    expect((res.observations.ws as { open: { n: number } }).open.n).toBe(2);
  });

  it("P4: min size in shares → PASS; in USD → FINDING", async () => {
    let x = await venue();
    let r = await runCli(x, ["P4"]);
    expect(r.results[0]!.status, r.results[0]!.conclusion).toBe("PASS");
    expect(r.results[0]!.observations.unit).toBe("shares");
    expect(liveOrders(x)).toHaveLength(0);
    expect(x.clob.forbiddenCalls).toEqual([]);
    await x.close();

    x = await venue({ ...RULES, minSize: "usd" });
    r = await runCli(x, ["P4"]);
    expect(r.results[0]!.status).toBe("FINDING");
    expect(r.results[0]!.observations.unit).toBe("usd");
    expect(r.code).toBe(0);
  });

  it("P5: hash = orderID, old timestamps rejected, MARKET BUY FOK accepted", async () => {
    const x = await venue();
    const r = await runCli(x, ["P5"]);
    const res = r.results[0]!;
    expect(res.status, res.conclusion).toBe("PASS");
    expect((res.observations.hash as { matches: boolean }).matches).toBe(true);
    expect((res.observations.timestampAge as { maxAcceptedSec: number }).maxAcceptedSec).toBe(5);
    expect((res.observations.marketBuy as { status: string }).status).toBe("matched");
    expect(liveOrders(x)).toHaveLength(0);
  });

  it("P6: fee from the balance equals the formula", async () => {
    const x = await venue();
    const r = await runCli(x, ["P6"]);
    const res = r.results[0]!;
    expect(res.status, res.conclusion).toBe("PASS");
    // 0.059499405 exact: the venue truncates to 5 decimals, half-even would give 0.0595.
    expect(res.observations.fee).toMatchObject({ fromBalance: "0.05949", formulaAtVwap: "0.05949" });
  });

  it("P6: a fill over several levels is charged once, at its VWAP", async () => {
    v = await startProbeVenue({ rules: RULES, cash: "20" });
    v.addMarket({
      ...structuredClone(CHEAP),
      asks: [
        { price: "0.15", size: "3" },
        { price: "0.35", size: "200" },
      ],
    });
    const res = (await runCli(v, ["P6"])).results[0]!;
    expect(res.status, res.conclusion).toBe("PASS");
    const fee = res.observations.fee as { fromBalance: string; formulaAtVwap: string; formulaPerLegExact: string };
    expect(fee.fromBalance).toBe(fee.formulaAtVwap);
    expect(Number(fee.formulaPerLegExact)).toBeLessThan(Number(fee.fromBalance) - 0.001);
  });

  it("P1: a self-trade executes (fake rule `match`)", async () => {
    const x = await venue();
    const r = await runCli(x, ["P1"]);
    const res = r.results[0]!;
    expect(res.status, res.conclusion).toBe("PASS");
    expect(res.observations.outcome).toBe("executed");
    expect(liveOrders(x)).toHaveLength(0);
  });

  it("P1: self-trade rejected / maker cancelled", async () => {
    let x = await venue({ ...RULES, selfTrade: "reject" });
    let r = await runCli(x, ["P1"]);
    expect(r.results[0]!.observations.outcome, r.results[0]!.conclusion).toBe("sell_rejected");
    expect(liveOrders(x)).toHaveLength(0);
    await x.close();
    x = await venue({ ...RULES, selfTrade: "reject-cancel-maker" });
    r = await runCli(x, ["P1"]);
    expect(r.results[0]!.observations.outcome, r.results[0]!.conclusion).toBe("sell_rejected_maker_cancelled");
    expect((r.results[0]!.observations.watch as { controlGoneMs: number | null }).controlGoneMs).toBeNull();
    expect(liveOrders(x)).toHaveLength(0);
    await x.close();
    x = await venue({ ...RULES, selfTrade: "cancel-maker" });
    r = await runCli(x, ["P1"]);
    expect(r.results[0]!.observations.outcome, r.results[0]!.conclusion).toBe("maker_cancelled");
    expect(liveOrders(x)).toHaveLength(0);
  });

  // Three venues, each waiting for real dead-man windows.
  it("P2: per-key vs per-wallet dead-man switch", { timeout: 30_000 }, async () => {
    let x = await venue({ ...RULES, deadManWindowMs: 300, deadManScope: "apiKey" });
    let r = await runCli(x, ["P2"]);
    expect(r.results[0]!.observations.scope, r.results[0]!.conclusion).toBe("apiKey");
    expect(r.results[0]!.status).toBe("PASS");
    expect(liveOrders(x)).toHaveLength(0);
    expect((r.results[0]!.observations.afterFire as { staysArmed: boolean }).staysArmed).toBe(true);
    await x.close();
    x = await venue({ ...RULES, deadManWindowMs: 300, deadManScope: "apiKey", deadManOneShot: true });
    r = await runCli(x, ["P2"]);
    expect(r.results[0]!.status, r.results[0]!.conclusion).toBe("PASS");
    expect((r.results[0]!.observations.afterFire as { staysArmed: boolean }).staysArmed).toBe(false);
    expect(r.results[0]!.conclusion).toContain("ONE-SHOT");
    expect(liveOrders(x)).toHaveLength(0);
    await x.close();
    x = await venue({ ...RULES, deadManWindowMs: 300, deadManScope: "wallet" });
    r = await runCli(x, ["P2"]);
    expect(r.results[0]!.observations.scope, r.results[0]!.conclusion).toBe("wallet");
    expect(r.results[0]!.status).toBe("FINDING");
    expect(liveOrders(x)).toHaveLength(0);
  });

  it("P3: times h1 and h2 POST / DELETE", async () => {
    const x = await venue();
    const r = await runCli(x, ["P3"]);
    const res = r.results[0]!;
    expect(res.status, res.conclusion).toBe("PASS");
    expect((res.observations.h1 as { post: { n: number } }).post.n).toBe(3);
    expect((res.observations.h2 as { cancel: { n: number } }).cancel.n).toBe(3);
    expect(liveOrders(x)).toHaveLength(0);
  });

  it("P7: relayer key pair checks", async () => {
    let x = await venue();
    let r = await runCli(x, ["P7"]);
    expect(r.results[0]!.status, r.results[0]!.conclusion).toBe("PASS");
    expect(r.results[0]!.observations.matrix).toMatchObject({
      nonce: { correct: 200, wrong_key: 401, wrong_address: 401, none: 401 },
      deployed: { correct: 200 },
    });
    await x.close();
    x = await venue();
    x.services.relayerChecksAddress = false;
    r = await runCli(x, ["P7"]);
    expect(r.results[0]!.status).toBe("FINDING");
    expect(r.results[0]!.conclusion).toContain("NOT checked");
  });

  it("P8: finds the per-message limit", async () => {
    const x = await venue();
    x.services.gamma.push(
      ...[1, 2, 3].map((i) => ({
        ...x.services.gamma[0]!,
        conditionId: `0x${String(i).repeat(64)}`,
        slug: `m${i}`,
        clobTokenIds: JSON.stringify([`${i}01`, `${i}02`]),
      })),
    );
    wireMarketWs(x, 4);
    const r = await runCli(x, ["P8"]);
    const res = r.results[0]!;
    expect(res.status, res.conclusion).toBe("FINDING");
    expect(res.observations.limits).toMatchObject({ perMessageOk: 4, perMessageFirstBad: 8 });
  });

  it("all: runs every probe in order, leaves nothing open, no secret in any output", async () => {
    const x = await venue({ ...RULES, deadManWindowMs: 300 });
    const r = await runCli(x, ["all"]);
    expect(r.results.map((p) => p.probe).sort()).toEqual(
      ["P1", "P2", "P3", "P4", "P5", "P6", "P7", "P8", "latency"].sort(),
    );
    for (const p of r.results) expect(["PASS", "FINDING"], `${p.probe}: ${p.conclusion}`).toContain(p.status);
    expect(r.code).toBe(0);
    expect(liveOrders(x)).toHaveLength(0);
    expect(x.clob.forbiddenCalls).toEqual([]);
    const pk = x.privateKey.slice(2).toLowerCase();
    expect(r.everything.toLowerCase()).not.toContain(pk);
    expect(r.everything).not.toContain(x.env.POLYMARKET_RELAYER_API_KEY);
  });
});

describe("P9 marketable minimum", () => {
  it("minimum size on every order → the $1 BUY is rejected (PASS, nothing held)", async () => {
    const x = await venue();
    x.addMarket(structuredClone(TIGHT));
    const res = (await runCli(x, ["P9"])).results[0]!;
    expect(res.status, res.conclusion).toBe("PASS");
    expect(res.conclusion).toContain("rejected by the minimum size");
    expect(res.observations.plan).toMatchObject({ ask: "0.51", mos: "5" });
    expect(liveOrders(x)).toHaveLength(0);
  });

  it("minimum only for resting orders → BUY and SELL below it are accepted", async () => {
    const x = await venue({ ...RULES, minSizeRestingOnly: true });
    x.addMarket(structuredClone(TIGHT));
    const res = (await runCli(x, ["P9"])).results[0]!;
    expect(res.status, res.conclusion).toBe("PASS");
    expect(res.conclusion).toMatch(
      /BUY of \$1 → 1\.9607 shares was ACCEPTED; a marketable SELL of 1\.96 shares was ACCEPTED/,
    );
    expect(liveOrders(x)).toHaveLength(0);
    expect(x.clob.forbiddenCalls).toEqual([]);
  });
});

describe("close-out reconciliation", () => {
  it("read-only: no open orders and cash = chain → PASS; an order left open → FINDING, nothing cancelled", async () => {
    const x = await venue();
    let r = await runCli(x, ["reconcile"], { onchain: fakeOnchain(x) });
    let res = r.results[0]!;
    expect(res.status, res.conclusion).toBe("PASS");
    expect(res.observations.cash).toMatchObject({ clob: "20", chain: "20", equal: true, aboveFloor: true });
    expect(x.clob.orders.size).toBe(0);

    expect((await runCli(x, ["P4"])).results[0]!.status).toBe("PASS");
    const left = [...x.clob.orders.values()][0]!;
    left.status = "LIVE";
    const before = x.clob.orders.size;
    r = await runCli(x, ["reconcile"], { onchain: fakeOnchain(x) });
    res = r.results[0]!;
    expect(res.status).toBe("FINDING");
    expect(res.conclusion).toContain("1 open order(s) on the probe key");
    expect(res.observations["openOrders.astra"]).toEqual([]);
    expect(x.clob.orders.size).toBe(before);
    expect(left.status).toBe("LIVE");
    expect(x.clob.forbiddenCalls).toEqual([]);
  });

  it("checks that /data/trades?after filters by match time", async () => {
    const x = await venue();
    expect((await runCli(x, ["P6"])).results[0]!.status).toBe("PASS");
    const trades = x.clob.trades;
    expect(trades.length).toBeGreaterThan(0);
    trades.push(...trades.map((t) => ({ ...t, id: `${t.id}-later` })));
    trades.forEach((t, i) => (t.match_time = String(1_790_000_000 + i * 60)));
    let res = (await runCli(x, ["reconcile"], { onchain: fakeOnchain(x) })).results[0]!;
    expect(res.status, res.conclusion).toBe("PASS");
    expect(res.observations.tradesAfter).toMatchObject({ trades: trades.length, before: 0, bound: "inclusive" });
    expect(res.conclusion).toContain("filters by match time (inclusive");

    // A venue that ignored `after` returns the earlier trades too.
    const filter = trades.filter.bind(trades);
    trades.filter = ((fn: (t: (typeof trades)[number]) => boolean) =>
      filter((t) => fn({ ...t, match_time: String(Number.MAX_SAFE_INTEGER) }))) as typeof trades.filter;
    res = (await runCli(x, ["reconcile"], { onchain: fakeOnchain(x) })).results[0]!;
    expect(res.status).toBe("FINDING");
    expect(res.conclusion).toContain("does not filter by match time");
  });

  it("cash below the $5 floor is reported", async () => {
    const x = await venue(RULES, "4.5");
    const res = (await runCli(x, ["reconcile"], { onchain: fakeOnchain(x) })).results[0]!;
    expect(res.status).toBe("FINDING");
    expect(res.conclusion).toContain("below the $5 floor");
  });
});

/** A tight book in the smoke's price band (CHEAP, 5 ticks wide, is skipped). */
const TIGHT: FakeMarket = {
  conditionId: `0x${"ab".repeat(32)}`,
  tokens: [
    "3333333333333333333333333333333333333333333333333333333333333333333333333333",
    "4444444444444444444444444444444444444444444444444444444444444444444444444444",
  ],
  tickSize: "0.01",
  minOrderSize: "5",
  negRisk: false,
  bids: [{ price: "0.50", size: "100" }],
  asks: [{ price: "0.51", size: "100" }],
  fee: { rate: "0.07", exponent: 1 },
};

describe("live smoke dry-run", () => {
  const smokeEnv = (x: ProbeVenue) => ({ ...x.env, LIVE_SMOKE: "1" });

  it("refuses to run without LIVE_SMOKE=1 and is not part of `all`", async () => {
    const x = await venue();
    const r = await runCli(x, ["smoke"]);
    expect(r.code).toBe(2);
    expect(r.stderr.join("\n")).toContain("LIVE_SMOKE=1");
    expect(r.results).toHaveLength(0);
    expect(x.clob.orders.size).toBe(0);
  });

  it("connection, post-only + cancel, FAK round trip, accounting = balances, reconciliation", async () => {
    const x = await venue();
    x.addMarket(structuredClone(TIGHT));
    const r = await runCli(x, ["smoke"], { env: smokeEnv(x), onchain: fakeOnchain(x) });
    const res = r.results[0]!;
    const checks = res.observations.checks as { step: string; name: string; ok: boolean; detail: string }[];
    expect(res.status, JSON.stringify(checks.filter((c) => !c.ok))).toBe("PASS");
    expect(r.code).toBe(0);
    expect(new Set(checks.map((c) => c.step))).toEqual(
      new Set(["connection", "post-only", "fak", "accounting", "reconcile", "logs"]),
    );
    expect((res.observations.market as { conditionId: string }).conditionId).toBe(TIGHT.conditionId);
    // Traded on the Astra key (nonce 1), never on the probe key.
    const keys = res.observations.keys as { astraApiKey: string; probeApiKey: string };
    expect(keys.astraApiKey).not.toBe(keys.probeApiKey);
    const owners = new Set([...x.clob.orders.values()].map((o) => o.owner));
    expect(owners).toEqual(new Set([keys.astraApiKey]));
    const acct = res.observations.accounting as { fills: { side: string }[]; feesPaid: string; dustShares: string };
    expect(acct.fills.map((f) => f.side)).toEqual(["BUY", "SELL"]);
    expect(acct.feesPaid).not.toBe("0");
    expect(liveOrders(x)).toHaveLength(0);
    expect(x.clob.forbiddenCalls).toEqual([]);
    expect(r.everything.toLowerCase()).not.toContain(x.privateKey.slice(2).toLowerCase());
    expect(r.everything).not.toContain(x.env.POLYMARKET_RELAYER_API_KEY);
  });

  it("a live order of the probe key (nonce 0) aborts before anything is placed", async () => {
    const x = await venue();
    x.addMarket(structuredClone(TIGHT));
    expect((await runCli(x, ["P4"])).results[0]!.status).toBe("PASS");
    const foreign = [...x.clob.orders.values()][0]!;
    foreign.status = "LIVE";
    const before = x.clob.orders.size;
    const r = await runCli(x, ["smoke"], { env: smokeEnv(x), onchain: fakeOnchain(x) });
    expect(r.results[0]).toMatchObject({ status: "BLOCKED", observations: { abort: { reason: "foreign_orders" } } });
    expect(x.clob.orders.size).toBe(before);
    expect(foreign.status).toBe("LIVE");
    expect(x.clob.forbiddenCalls).toEqual([]);
  });

  it("a venue debit 1 micro above the booked BUY → FAIL (accounting ≠ balances)", async () => {
    const x = await venue();
    x.addMarket(structuredClone(TIGHT));
    const bal = x.clob.balances;
    const set = bal.set.bind(bal);
    bal.set = (k, v) => set(k, k.endsWith(":COLLATERAL:") && v < (bal.get(k) ?? 0n) ? v - 1n : v);
    const r = await runCli(x, ["smoke"], { env: smokeEnv(x), onchain: fakeOnchain(x) });
    const res = r.results[0]!;
    expect(res.status).toBe("FAIL");
    expect(res.conclusion).toContain("CLOB balances = booked");
    expect(r.code).toBe(1);
    expect(liveOrders(x)).toHaveLength(0);
  });
});
