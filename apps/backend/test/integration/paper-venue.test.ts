import { ONE } from "@astra/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { inject } from "vitest";
import { WebSocket } from "ws";
import { createDb, type DbHandle } from "../../src/db/client.js";
import { L2Signer } from "../../src/venues/polymarket/auth.js";
import type { Resolution } from "../../src/venues/polymarket/data-api.js";
import { ManualMarketData } from "../../src/venues/sim/exchange/market-data.js";
import { waitFor } from "../../src/venues/ws/test-server.js";
import { startPaperRuntime, type PaperRuntime, type PaperRuntimeOptions } from "../../src/venues/paper/runtime.js";
import { bumpEpoch, emptyRows, FencedError, pruneCandidates, writeRows } from "../../src/venues/paper/store.js";
import { PaperVenueError, type PaperMarketParams } from "../../src/venues/paper/types.js";
import type { Hex, VenueMarket } from "../../src/venues/types.js";
import {
  buyItem,
  cleanupPaper,
  d,
  freshMarket,
  limitItem,
  lv,
  op,
  paperAccount,
  sellItem,
  type TestAccount,
} from "./paper-venue-kit.js";

/**
 * The paper venue runtime (in-process, market data by hand): epoch fencing, restore round-trip,
 * idempotent wallet operations, atomic withdraw, resolutions.
 */

let h: DbHandle;
const wallets: string[] = [];
const markets: string[] = [];
const accountIds: string[] = [];
const runtimes: PaperRuntime[] = [];

beforeAll(() => {
  h = createDb({ DATABASE_URL: inject("databaseUrl"), DATABASE_POOL_MAX: 6 });
});

afterEach(async () => {
  for (const r of runtimes.splice(0)) await r.stop();
});

afterAll(async () => {
  await cleanupPaper(h.sql, wallets, markets, accountIds);
  await h.close();
});

async function account(): Promise<TestAccount> {
  const a = await paperAccount(h.sql);
  wallets.push(a.wallet);
  accountIds.push(a.accountId);
  return a;
}

function market(o: Parameters<typeof freshMarket>[0] = {}): VenueMarket {
  const m = freshMarket(o);
  markets.push(m.conditionId);
  return m;
}

interface Started {
  rt: PaperRuntime;
  md: ManualMarketData;
  fatal: unknown[];
}

/** A runtime whose market data is set by hand; every book of `books` is seeded before the start. */
async function start(
  params: PaperMarketParams[],
  o: Partial<PaperRuntimeOptions> = {},
  md = new ManualMarketData(),
): Promise<Started> {
  const fatal: unknown[] = [];
  const rt = await startPaperRuntime({
    sql: h.sql,
    latency: "off",
    marketData: { factory: md.factory, isStale: () => false },
    verifySignatures: false,
    rateLimits: false,
    // Settlement off the path: these tests sell right after a buy (the core tests cover the hold of unmined shares).
    mineMs: 0,
    confirmMs: 1_000_000,
    markets: params,
    onFatal: (err) => fatal.push(err),
    ...o,
  });
  runtimes.push(rt);
  return { rt, md, fatal };
}

function seedBook(md: ManualMarketData, m: VenueMarket): void {
  md.setBook(m.conditionId, m.tokens[0]!.tokenId, [lv("0.48", "100")], [lv("0.52", "100")]);
  md.setBook(m.conditionId, m.tokens[1]!.tokenId, [lv("0.48", "100")], [lv("0.52", "100")]);
}

async function stopRuntime(rt: PaperRuntime): Promise<void> {
  await rt.stop();
  runtimes.splice(runtimes.indexOf(rt), 1);
}

const keyOf = (rt: PaperRuntime, a: TestAccount) => rt.wallets.byApiKey(a.key.apiKey)!;

/** A CLOB request to the runtime's server with the account's L2 headers. */
async function http(
  rt: PaperRuntime,
  a: TestAccount,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const text = body === undefined ? null : JSON.stringify(body);
  const headers = new L2Signer(a.key.signer, a.key).headers(Math.floor(Date.now() / 1000), method, path, text);
  const r = await fetch(`${rt.exchange.clobUrl}${path}`, {
    method,
    headers: { ...headers, "content-type": "application/json" },
    body: text ?? undefined,
  });
  const raw = await r.text();
  try {
    return { status: r.status, body: JSON.parse(raw) as unknown };
  } catch {
    return { status: r.status, body: raw };
  }
}

const orderStatus = async (id: string) =>
  (await h.sql<{ status: string }[]>`select status from paper_orders where id = ${id.toLowerCase()}`)[0]?.status;
const lower = (ms: readonly VenueMarket[]) => ms.map((m) => m.conditionId.toLowerCase());

describe("paper venue: epoch fencing", () => {
  it("a newer epoch fences the older writer", async () => {
    const e1 = await bumpEpoch(h.sql);
    const e2 = await bumpEpoch(h.sql);
    expect(e2).toBe(e1 + 1n);
    await expect(writeRows(h.sql, e1, emptyRows())).rejects.toBeInstanceOf(FencedError);
    await writeRows(h.sql, e2, emptyRows());
  });

  it("a second worker takes over: the first one's next commit is fatal and never lands", async () => {
    const a = await account();
    const one = await start([]);
    await one.rt.accounts.createWallet(op(), { accountId: a.accountId, wallet: a.wallet, initialCash: 100n * ONE });
    const two = await start([]);
    expect(two.rt.epoch).toBe(one.rt.epoch + 1n);
    await expect(one.rt.accounts.deposit(op(), a.wallet, 5n * ONE)).rejects.toBeInstanceOf(FencedError);
    expect(one.fatal).toHaveLength(1);
    expect(one.fatal[0]).toBeInstanceOf(FencedError);
    const [row] = await h.sql<
      { cash: bigint }[]
    >`select cash_micros as cash from paper_wallets where address = ${a.wallet}`;
    expect(row!.cash).toBe(100n * ONE);
    expect(await two.rt.accounts.balances(a.wallet)).toEqual({ cash: 100n * ONE, pending: 0n });
  });
});

describe("paper venue: restore", () => {
  it("round-trips wallets, positions, orders, trades, claims and markets through Postgres", async () => {
    const a = await account();
    const m = market();
    const params = [{ market: m, takerDelay: null }];
    const md = new ManualMarketData();
    seedBook(md, m);
    const one = await start(params, {}, md);
    await one.rt.accounts.createWallet(op(), { accountId: a.accountId, wallet: a.wallet, initialCash: 100n * ONE });
    one.rt.accounts.registerKey(a.key);
    const k = keyOf(one.rt, a);
    const [yes, no] = m.tokens.map((t) => t.tokenId) as [string, string];
    const resting = await one.rt.core.place(k, limitItem(k, yes, "BUY", "0.40", "10"));
    expect(resting.success).toBe(true);
    const fill = await one.rt.core.place(k, buyItem(k, yes, "10", "0.60"));
    expect(fill.status).toBe("matched");
    const sell = await one.rt.core.place(k, limitItem(k, yes, "SELL", "0.70", "5"));
    const gone = await one.rt.core.place(k, limitItem(k, no, "BUY", "0.30", "10"));
    expect(one.rt.core.cancel(k, gone.orderID)).toBeNull();
    await one.rt.queue.drain();

    const mine = (rt: PaperRuntime) => {
      const s = rt.core.snapshot();
      const w = a.wallet;
      return {
        wallet: s.wallets.wallets.find((x) => x.address === w),
        orders: s.orders.filter((o) => o.wallet === w).sort((x, y) => x.id.localeCompare(y.id)),
        trades: s.trades.filter((t) => t.takerWallet === w).sort((x, y) => x.id.localeCompare(y.id)),
        claims: s.claims.filter((c) => c.wallet === w),
        market: s.markets.find((x) => x.conditionId === m.conditionId),
      };
    };
    const before = mine(one.rt);
    expect(before.orders.map((o) => o.status).sort()).toEqual(["CANCELED", "LIVE", "LIVE", "MATCHED"]);
    expect(before.trades.length).toBeGreaterThan(0);
    await stopRuntime(one.rt);

    const md2 = new ManualMarketData();
    seedBook(md2, m);
    const two = await start([], {}, md2);
    expect(two.rt.loaded.skipped).toBe(0);
    expect(mine(two.rt)).toEqual(before);
    // The restored orders are live in the core: the resting SELL can be cancelled, the resting BUY still reserves.
    two.rt.accounts.registerKey(a.key);
    const k2 = keyOf(two.rt, a);
    expect(two.rt.core.cancel(k2, sell.orderID)).toBeNull();
    expect(two.rt.core.withdrawable(a.wallet)).toBe(two.rt.wallets.peek(a.wallet)!.cash - d("4"));
    expect(two.rt.core.orders.get(resting.orderID.toLowerCase())?.status).toBe("LIVE");
  });
});

describe("paper venue: wallet operations", () => {
  it("are idempotent by opId (memory and Postgres); another payload is a conflict", async () => {
    const a = await account();
    const one = await start([]);
    const create = op();
    const r1 = await one.rt.accounts.createWallet(create, {
      accountId: a.accountId,
      wallet: a.wallet,
      initialCash: 100n * ONE,
    });
    expect(r1).toMatchObject({ opId: create.opId, kind: "init", amount: 100n * ONE, cash: 100n * ONE });
    expect(
      await one.rt.accounts.createWallet(create, { accountId: a.accountId, wallet: a.wallet, initialCash: 100n * ONE }),
    ).toEqual(r1);
    await expect(
      one.rt.accounts.createWallet(
        { ...create, requestHash: "other" },
        { accountId: a.accountId, wallet: a.wallet, initialCash: 1n },
      ),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      one.rt.accounts.createWallet(op(), { accountId: a.accountId, wallet: a.wallet, initialCash: 1n }),
    ).rejects.toMatchObject({ code: "exists" });

    const dep = op();
    const [x, y] = await Promise.all([
      one.rt.accounts.deposit(dep, a.wallet, 5n * ONE),
      one.rt.accounts.deposit(dep, a.wallet, 5n * ONE),
    ]);
    expect(x).toEqual(y);
    expect(x.cash).toBe(105n * ONE);
    expect((await one.rt.accounts.balances(a.wallet)).cash).toBe(105n * ONE);

    // A failed withdraw is not recorded: the same opId succeeds once the money is there.
    const wd = op();
    await expect(one.rt.accounts.withdraw(wd, a.wallet, 200n * ONE)).rejects.toMatchObject({ code: "insufficient" });
    await one.rt.accounts.deposit(op(), a.wallet, 100n * ONE);
    const w1 = await one.rt.accounts.withdraw(wd, a.wallet, 200n * ONE);
    expect(w1.cash).toBe(5n * ONE);
    await stopRuntime(one.rt);

    // After a restart the stored results come from Postgres.
    const two = await start([]);
    expect(await two.rt.accounts.deposit(dep, a.wallet, 5n * ONE)).toEqual(x);
    expect(await two.rt.accounts.withdraw(wd, a.wallet, 200n * ONE)).toEqual(w1);
    await expect(two.rt.accounts.deposit({ ...dep, requestHash: "other" }, a.wallet, 5n * ONE)).rejects.toMatchObject({
      code: "conflict",
    });
    expect((await two.rt.accounts.balances(a.wallet)).cash).toBe(5n * ONE);
    const ledger = await h.sql<
      { kind: string; amount: bigint }[]
    >`select kind, amount_micros as amount from paper_ledger where address = ${a.wallet} order by ts`;
    expect(ledger.map((l) => l.kind)).toEqual(["init", "deposit", "deposit", "withdraw"]);
  });

  it("rejects unknown and closed wallets; registerKey never creates one", async () => {
    const a = await account();
    const b = await account();
    const one = await start([]);
    await expect(one.rt.accounts.deposit(op(), b.wallet, ONE)).rejects.toMatchObject({ code: "unknown_wallet" });
    expect(() => one.rt.accounts.registerKey(b.key)).toThrow(PaperVenueError);
    expect(one.rt.wallets.peek(b.wallet)).toBeUndefined();
    await one.rt.accounts.createWallet(op(), { accountId: a.accountId, wallet: a.wallet, initialCash: ONE });
    one.rt.accounts.registerKey(a.key);
    one.rt.accounts.registerKey(a.key); // idempotent
    await one.rt.accounts.closeWallet(a.wallet);
    expect(one.rt.wallets.byApiKey(a.key.apiKey)).toBeUndefined();
    await expect(one.rt.accounts.balances(a.wallet)).rejects.toMatchObject({ code: "unknown_wallet" });
    expect(() => one.rt.accounts.registerKey(a.key)).toThrow(/no paper wallet/);
    const [row] = await h.sql<
      { closed: boolean }[]
    >`select closed_at is not null as closed from paper_wallets where address = ${a.wallet}`;
    expect(row!.closed).toBe(true);
    await stopRuntime(one.rt);
    const two = await start([], { keys: [a.key] });
    expect(two.rt.loaded.rejectedKeys).toBe(1);
    await expect(two.rt.accounts.positions(a.wallet)).rejects.toMatchObject({ code: "unknown_wallet" });
  });

  it("withdraw is atomic: min(cash, cash − pending) − reserved, concurrent withdraws never overdraw", async () => {
    const a = await account();
    const m = market();
    const md = new ManualMarketData();
    seedBook(md, m);
    const { rt } = await start([{ market: m, takerDelay: null }], { confirmMs: 300 }, md);
    await rt.accounts.createWallet(op(), { accountId: a.accountId, wallet: a.wallet, initialCash: 100n * ONE });
    rt.accounts.registerKey(a.key);
    const k = keyOf(rt, a);
    const yes = m.tokens[0]!.tokenId;

    // Reserved: a resting BUY of 10 @ 0.30 holds 3.
    await rt.core.place(k, limitItem(k, yes, "BUY", "0.30", "10"));
    await expect(rt.accounts.withdraw(op(), a.wallet, 97_000_001n)).rejects.toMatchObject({ code: "insufficient" });

    // Pending: a SELL's proceeds are not withdrawable until CONFIRMED.
    await rt.core.place(k, buyItem(k, yes, "10", "0.60"));
    await new Promise((r) => setTimeout(r, 600)); // the BUY confirms
    await rt.queue.drain();
    expect((await rt.accounts.balances(a.wallet)).pending).toBe(0n);
    const shares = rt.wallets.shares(a.wallet, yes);
    const sold = await rt.core.place(k, sellItem(k, yes, "10", "0.40"));
    expect(sold.success).toBe(true);
    const b = await rt.accounts.balances(a.wallet);
    expect(b.pending).toBeGreaterThan(0n);
    expect(shares).toBeGreaterThan(d("10"));
    const allowed = b.cash - b.pending - d("3");
    expect(rt.core.withdrawable(a.wallet)).toBe(allowed);
    await expect(rt.accounts.withdraw(op(), a.wallet, allowed + 1n)).rejects.toMatchObject({ code: "insufficient" });

    // Two concurrent withdraws of 60 % each: exactly one succeeds.
    const part = (allowed * 6n) / 10n;
    const results = await Promise.allSettled([
      rt.accounts.withdraw(op(), a.wallet, part),
      rt.accounts.withdraw(op(), a.wallet, part),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "insufficient" } });
    expect(rt.core.withdrawable(a.wallet)).toBe(allowed - part);
  });
});

describe("paper venue: resolutions", () => {
  const res = (conditionId: string, o: Partial<Resolution>): Resolution =>
    ({
      conditionId: conditionId as Hex,
      questionId: null,
      status: "resolved",
      kind: "resolved",
      payouts: null,
      winnerIndex: null,
      wasDisputed: false,
      resolvedAt: null,
      lastUpdatedAt: null,
      transactionHash: null,
      ...o,
    }) as Resolution;

  it("pays out winner, split and voided markets from the Data API poll; persisted across a restart", async () => {
    const a = await account();
    const past = Date.now() - 60_000;
    const win = market({ endDate: past });
    const split = market({ endDate: past });
    const voided = market({ endDate: past });
    const pending = market({ endDate: past });
    const all = [win, split, voided, pending];
    const md = new ManualMarketData();
    for (const m of all) seedBook(md, m);
    const answers = new Map<string, Resolution>([
      [win.conditionId, res(win.conditionId, { kind: "resolved", payouts: [ONE, 0n] })],
      [split.conditionId, res(split.conditionId, { kind: "resolved", payouts: [ONE / 2n, ONE / 2n] })],
      [voided.conditionId, res(voided.conditionId, { kind: "canceled", payouts: [ONE / 2n, ONE / 2n] })],
      [pending.conditionId, res(pending.conditionId, { kind: "pending" })],
    ]);
    const asked: string[][] = [];
    const upstream = {
      resolutions: async (ids: readonly string[]) => {
        asked.push([...ids]);
        return ids.map((id) => answers.get(id)!).filter(Boolean);
      },
    };
    const { rt } = await start(
      all.map((m) => ({ market: m, takerDelay: null })),
      { upstream, resolverMs: 3_600_000 },
      md,
    );
    await rt.accounts.createWallet(op(), { accountId: a.accountId, wallet: a.wallet, initialCash: 100n * ONE });
    rt.accounts.registerKey(a.key);
    const k = keyOf(rt, a);
    for (const m of all) await rt.core.place(k, buyItem(k, m.tokens[0]!.tokenId, "5.2", "0.60"));
    const resting = await rt.core.place(k, limitItem(k, pending.tokens[1]!.tokenId, "BUY", "0.10", "10"));
    await rt.queue.drain();
    const shares = (m: VenueMarket) => rt.wallets.shares(a.wallet, m.tokens[0]!.tokenId);
    expect(shares(win)).toBe(d("10"));

    expect(await rt.resolveMarkets()).toBe(3);
    expect(asked.flat().sort()).toEqual(all.map((m) => m.conditionId).sort());
    await rt.queue.drain();
    const redeemable = await rt.accounts.redeemable(
      a.wallet,
      all.map((m) => m.conditionId),
    );
    expect([...redeemable].sort()).toEqual([win, split, voided].map((m) => m.conditionId).sort());
    expect(rt.core.orders.get(resting.orderID.toLowerCase())?.status).toBe("LIVE");
    const rows = await h.sql<{ condition_id: string; voided: boolean }[]>`
      select condition_id, voided from paper_resolutions where condition_id = any(${[win, split, voided].map((m) => m.conditionId)})`;
    expect(new Map(rows.map((r) => [r.condition_id, r.voided]))).toEqual(
      new Map([
        [win.conditionId, false],
        [split.conditionId, false],
        [voided.conditionId, true],
      ]),
    );
    await expect(
      rt.accounts.redeem(a.wallet, [{ conditionId: pending.conditionId, negRisk: false }]),
    ).rejects.toMatchObject({ code: "invalid" });
    await stopRuntime(rt);

    // Restored resolutions redeem after a restart: 10 × 1, 10 × 0.5, 10 × 0.5.
    const md2 = new ManualMarketData();
    for (const m of all) seedBook(md2, m);
    const two = await start([], {}, md2);
    const before = two.rt.wallets.peek(a.wallet)!.cash;
    const out = await two.rt.accounts.redeem(
      a.wallet,
      [win, split, voided].map((m) => ({ conditionId: m.conditionId, negRisk: false })),
    );
    expect(out).toEqual({ txHash: null, payout: 20n * ONE });
    expect((await two.rt.accounts.balances(a.wallet)).cash).toBe(before + 20n * ONE);
    expect(await two.rt.accounts.tokenBalances(a.wallet, [win.tokens[0]!.tokenId])).toEqual(
      new Map([[win.tokens[0]!.tokenId, 0n]]),
    );
    const [led] = await h.sql<
      { n: number }[]
    >`select count(*)::int as n from paper_ledger where address = ${a.wallet} and kind = 'redeem'`;
    expect(led!.n).toBeGreaterThan(0);
  });

  it("the market-state poll closes a market and cancels its live orders", async () => {
    const a = await account();
    const m = market();
    const md = new ManualMarketData();
    seedBook(md, m);
    let closed = false;
    const upstream = {
      markets: async (ids: readonly string[]) =>
        ids.map((id) => ({ conditionId: id, closed, acceptingOrders: !closed })),
    };
    const { rt } = await start(
      [{ market: m, takerDelay: null }],
      { upstream, refresh: { fullMs: 0, nearMs: 3_600_000 } },
      md,
    );
    await rt.accounts.createWallet(op(), { accountId: a.accountId, wallet: a.wallet, initialCash: 100n * ONE });
    rt.accounts.registerKey(a.key);
    const k = keyOf(rt, a);
    const o = await rt.core.place(k, limitItem(k, m.tokens[0]!.tokenId, "BUY", "0.40", "10"));
    await rt.refreshMarkets();
    expect(rt.core.orders.get(o.orderID.toLowerCase())?.status).toBe("LIVE");
    closed = true;
    await rt.refreshMarkets();
    await rt.queue.drain();
    expect(rt.core.orders.get(o.orderID.toLowerCase())?.status).toBe("CANCELED");
    expect(rt.core.marketById(m.conditionId)?.closed).toBe(true);
    const [row] = await h.sql<
      { status: string }[]
    >`select status from paper_orders where id = ${o.orderID.toLowerCase()}`;
    expect(row!.status).toBe("CANCELED");
    const [mk] = await h.sql<
      { closed: boolean }[]
    >`select (market->>'closed')::boolean as closed from paper_markets where condition_id = ${m.conditionId.toLowerCase()}`;
    expect(mk?.closed).toBe(true);
  });

  it("redeemable lists only resolved markets where the wallet holds paying shares", async () => {
    const a = await account();
    const win = market();
    const lose = market();
    const none = market();
    const voided = market();
    const unresolved = market();
    const all = [win, lose, none, voided, unresolved];
    const md = new ManualMarketData();
    for (const m of all) seedBook(md, m);
    const { rt } = await start(
      all.map((m) => ({ market: m, takerDelay: null })),
      {},
      md,
    );
    await rt.accounts.createWallet(op(), { accountId: a.accountId, wallet: a.wallet, initialCash: 100n * ONE });
    rt.accounts.registerKey(a.key);
    const k = keyOf(rt, a);
    for (const m of [win, lose, voided, unresolved])
      expect((await rt.core.place(k, buyItem(k, m.tokens[0]!.tokenId, "5.2", "0.60"))).status).toBe("matched");
    rt.exchange.resolve(win.conditionId, win.tokens[0]!.tokenId);
    rt.exchange.resolve(lose.conditionId, lose.tokens[1]!.tokenId);
    rt.exchange.resolve(none.conditionId, none.tokens[0]!.tokenId);
    rt.exchange.resolve(voided.conditionId, "voided");
    const r = await rt.accounts.redeemable(
      a.wallet,
      all.map((m) => m.conditionId),
    );
    expect([...r].map((x) => x.toLowerCase()).sort()).toEqual(lower([win, voided]).sort());
  });
});

describe("paper venue: surface and wallet close", () => {
  it("serves no /sim/* routes; redeem goes through the RPC and answers only after its commit", async () => {
    const a = await account();
    const m = market();
    const md = new ManualMarketData();
    seedBook(md, m);
    let redeemCommitted = false;
    const { rt } = await start(
      [{ market: m, takerDelay: null }],
      {
        writeHook: async (_tx, rows) => {
          if (!rows.ledger.some((l) => l.kind === "redeem")) return;
          await new Promise((r) => setTimeout(r, 200));
          redeemCommitted = true;
        },
      },
      md,
    );
    await rt.accounts.createWallet(op(), { accountId: a.accountId, wallet: a.wallet, initialCash: 100n * ONE });
    rt.accounts.registerKey(a.key);
    const k = keyOf(rt, a);
    const yes = m.tokens[0]!.tokenId;
    expect((await rt.core.place(k, buyItem(k, yes, "5.2", "0.60"))).status).toBe("matched");
    rt.exchange.resolve(m.conditionId, yes);
    await rt.queue.drain();

    expect((await http(rt, a, "GET", "/data/orders")).status).toBe(200);
    for (const [method, path] of [
      ["POST", "/sim/redeem"],
      ["GET", "/sim/state"],
      ["POST", "/sim/resolve"],
    ] as const) {
      const r = await http(rt, a, method, path, method === "POST" ? { conditionId: m.conditionId } : undefined);
      expect(r.status, `${method} ${path}`).toBe(404);
    }
    expect(rt.wallets.shares(a.wallet, yes)).toBe(d("10"));

    const before = rt.wallets.peek(a.wallet)!.cash;
    const out = await rt.accounts.redeem(a.wallet, [{ conditionId: m.conditionId, negRisk: false }]);
    expect(redeemCommitted).toBe(true);
    expect(out).toEqual({ txHash: null, payout: 10n * ONE });
    const [row] = await h.sql<
      { cash: bigint }[]
    >`select cash_micros as cash from paper_wallets where address = ${a.wallet}`;
    expect(row!.cash).toBe(before + 10n * ONE);
  });

  it("closeWallet closes the key's user-WS connections; the dropped key authenticates neither REST nor WS", async () => {
    const a = await account();
    const { rt } = await start([]);
    await rt.accounts.createWallet(op(), { accountId: a.accountId, wallet: a.wallet, initialCash: 10n * ONE });
    rt.accounts.registerKey(a.key);
    expect((await http(rt, a, "GET", "/data/orders")).status).toBe(200);

    const connect = async () => {
      const ws = new WebSocket(rt.exchange.userWsUrl);
      const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      const pong = new Promise<void>((resolve) =>
        ws.on("message", (x) => (x.toString() === "PONG" ? resolve() : undefined)),
      );
      ws.send(
        JSON.stringify({
          auth: { apiKey: a.key.apiKey, secret: a.key.secret, passphrase: a.key.passphrase },
          markets: [],
        }),
      );
      ws.send("PING");
      return { ws, closed, pong };
    };
    const c = await connect();
    await c.pong; // messages are handled in order: the auth went through
    await rt.accounts.closeWallet(a.wallet);
    expect(await c.closed).toBe(4401);

    const r = await http(rt, a, "GET", "/data/orders");
    expect(r).toEqual({ status: 401, body: { error: "Unauthorized/Invalid api key" } });
    const again = await connect();
    expect(await again.closed).toBe(4401);
  });
});

describe("paper venue: DELAYED orders", () => {
  const MSG = "Order is in matching delay, try again in a moment";

  it("closeWallet and a market close cancel DELAYED orders; a client cancel still answers 'in matching delay'", async () => {
    const a = await account();
    const b = await account();
    const sports = market();
    const itode = market();
    const md = new ManualMarketData();
    seedBook(md, sports);
    seedBook(md, itode);
    const closedIds = new Set<string>();
    const upstream = {
      markets: async (ids: readonly string[]) =>
        ids.map((id) => ({ conditionId: id, closed: closedIds.has(id), acceptingOrders: !closedIds.has(id) })),
    };
    const { rt } = await start(
      [
        { market: sports, takerDelay: { kind: "sports", ms: 60_000 } },
        { market: itode, takerDelay: { kind: "itode", ms: 60_000 } },
      ],
      { upstream, refresh: { fullMs: 0, nearMs: 3_600_000 } },
      md,
    );
    for (const x of [a, b]) {
      await rt.accounts.createWallet(op(), { accountId: x.accountId, wallet: x.wallet, initialCash: 100n * ONE });
      rt.accounts.registerKey(x.key);
    }
    const ka = keyOf(rt, a);
    const kb = keyOf(rt, b);

    // Sports delay: `delayed` at once; a client cancel (core and DELETE /order) keeps answering "in matching delay".
    const delayed = await rt.core.place(ka, buyItem(ka, sports.tokens[0]!.tokenId, "5.2", "0.60"));
    expect(delayed).toMatchObject({ success: true, status: "delayed" });
    const id = delayed.orderID.toLowerCase();
    expect(rt.core.cancel(ka, id)).toBe(MSG);
    expect(await http(rt, a, "DELETE", "/order", { orderID: delayed.orderID })).toEqual({
      status: 200,
      body: { canceled: [], not_canceled: { [delayed.orderID]: MSG } },
    });
    expect(rt.core.orders.get(id)?.status).toBe("DELAYED");

    // closeWallet cancels it.
    await rt.accounts.closeWallet(a.wallet);
    expect(rt.core.orders.get(id)?.status).toBe("CANCELED");
    expect(await orderStatus(id)).toBe("CANCELED");

    // Market close: an announced (sports) DELAYED order is cancelled; a held (itode) one is dropped and its request
    // rejected at once.
    const bSports = await rt.core.place(kb, buyItem(kb, sports.tokens[0]!.tokenId, "5.2", "0.60"));
    expect(bSports.status).toBe("delayed");
    const held = rt.core.place(kb, buyItem(kb, itode.tokens[0]!.tokenId, "5.2", "0.60"));
    const heldOrder = () =>
      [...rt.core.orders.values()].find((o) => o.market.conditionId === itode.conditionId && o.status === "DELAYED");
    await waitFor(() => heldOrder() !== undefined, 2_000, "itode hold");
    const heldId = heldOrder()!.id;
    closedIds.add(sports.conditionId);
    closedIds.add(itode.conditionId);
    await rt.refreshMarkets();
    expect(await held).toMatchObject({ success: false, errorMsg: "the market is closed" });
    await rt.queue.drain();
    expect(rt.core.orders.get(bSports.orderID.toLowerCase())?.status).toBe("CANCELED");
    expect(await orderStatus(bSports.orderID)).toBe("CANCELED");
    expect(rt.core.orders.has(heldId)).toBe(false);
    expect(await orderStatus(heldId)).toBe("CANCELED");
    expect(rt.core.withdrawable(b.wallet)).toBe(100n * ONE);
  });

  it("a resolution cancels DELAYED orders", async () => {
    const a = await account();
    const m = market();
    const md = new ManualMarketData();
    seedBook(md, m);
    const { rt } = await start([{ market: m, takerDelay: { kind: "sports", ms: 60_000 } }], {}, md);
    await rt.accounts.createWallet(op(), { accountId: a.accountId, wallet: a.wallet, initialCash: 100n * ONE });
    rt.accounts.registerKey(a.key);
    const k = keyOf(rt, a);
    const o = await rt.core.place(k, buyItem(k, m.tokens[0]!.tokenId, "5.2", "0.60"));
    expect(o.status).toBe("delayed");
    rt.exchange.resolve(m.conditionId, m.tokens[0]!.tokenId);
    await rt.queue.drain();
    expect(rt.core.orders.get(o.orderID.toLowerCase())?.status).toBe("CANCELED_MARKET_RESOLVED");
    expect(await orderStatus(o.orderID)).toBe("CANCELED_MARKET_RESOLVED");
  });
});

describe("paper venue: dead-man across a restart", () => {
  it('runs on from the restored last_heartbeat_at; a new heartbeat chain starts at ""', async () => {
    const a = await account();
    const b = await account();
    const m = market();
    const md = new ManualMarketData();
    seedBook(md, m);
    const one = await start([{ market: m, takerDelay: null }], { deadManMs: 3_000 }, md);
    const ids = new Map<string, string>();
    for (const x of [a, b]) {
      await one.rt.accounts.createWallet(op(), { accountId: x.accountId, wallet: x.wallet, initialCash: 100n * ONE });
      one.rt.accounts.registerKey(x.key);
      const k = keyOf(one.rt, x);
      ids.set(
        x.wallet,
        (await one.rt.core.place(k, limitItem(k, m.tokens[0]!.tokenId, "BUY", "0.30", "10"))).orderID.toLowerCase(),
      );
      expect((await http(one.rt, x, "POST", "/v1/heartbeats", { heartbeat_id: "" })).status).toBe(200);
    }
    await one.rt.queue.drain();
    const [hb] = await h.sql<{ ms: number }[]>`
      select (extract(epoch from last_heartbeat_at) * 1000)::float8 as ms from paper_wallets where address = ${a.wallet}`;
    const lastBeat = hb!.ms;
    expect(lastBeat).toBeGreaterThan(Date.now() - 2_000);
    await stopRuntime(one.rt);

    const md2 = new ManualMarketData();
    seedBook(md2, m);
    const two = await start([], { deadManMs: 3_000, keys: [a.key, b.key] }, md2);
    const idA = ids.get(a.wallet)!;
    const idB = ids.get(b.wallet)!;
    expect(two.rt.core.orders.get(idA)?.status).toBe("LIVE");
    // b's engine heartbeats again: its old id is unknown after the restart, the chain restarts at "".
    const stale = await http(two.rt, b, "POST", "/v1/heartbeats", { heartbeat_id: "0123456789abcdef" });
    expect(stale).toMatchObject({ status: 400, body: { error: "Invalid Heartbeat ID", heartbeat_id: "" } });
    expect((await http(two.rt, b, "POST", "/v1/heartbeats", { heartbeat_id: "" })).status).toBe(200);

    // a never heartbeats again: its live order goes deadManMs after its last heartbeat (not never).
    await waitFor(() => two.rt.core.orders.get(idA)?.status === "CANCELED", 6_000, "dead-man cancel");
    expect(Date.now()).toBeGreaterThanOrEqual(lastBeat + 3_000);
    await two.rt.queue.drain();
    expect(await orderStatus(idA)).toBe("CANCELED");
    expect(two.rt.core.orders.get(idB)?.status).toBe("LIVE");
  });
});

describe("paper venue: market data and market rows", () => {
  it("release unsubscribes a market once its open orders are gone; a retain in between keeps it", async () => {
    const a = await account();
    const busy = market();
    const idle = market();
    const md = new ManualMarketData();
    seedBook(md, busy);
    seedBook(md, idle);
    const pBusy = { market: busy, takerDelay: null };
    const { rt } = await start([pBusy, { market: idle, takerDelay: null }], { releaseSweepMs: 20 }, md);
    await rt.accounts.createWallet(op(), { accountId: a.accountId, wallet: a.wallet, initialCash: 100n * ONE });
    rt.accounts.registerKey(a.key);
    const k = keyOf(rt, a);
    const tokens = (m: VenueMarket) => m.tokens.map((t) => t.tokenId);
    const subscribed = (m: VenueMarket) => tokens(m).some((t) => md.subscribed.has(t) || rt.core.isSubscribed(t));
    await waitFor(
      () => rt.core.isSubscribed(tokens(busy)[0]!) && rt.core.isSubscribed(tokens(idle)[0]!),
      2_000,
      "subscribed",
    );
    const o = await rt.core.place(k, limitItem(k, tokens(busy)[0]!, "BUY", "0.30", "10"));

    rt.release([busy.conditionId, idle.conditionId]);
    // No orders: unsubscribed at once.
    expect(subscribed(idle)).toBe(false);
    // A resting order keeps the busy market's data until it closes.
    expect(rt.releasing.has(busy.conditionId.toLowerCase())).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(subscribed(busy)).toBe(true);

    // A retain in between keeps the subscription after the order closes.
    rt.retain([pBusy]);
    expect(rt.core.cancel(k, o.orderID)).toBeNull();
    await new Promise((r) => setTimeout(r, 100));
    expect(subscribed(busy)).toBe(true);
    expect(rt.releasing.has(busy.conditionId.toLowerCase())).toBe(false);

    // Released again with an order: unsubscribed once it is gone.
    const o2 = await rt.core.place(k, limitItem(k, tokens(busy)[0]!, "BUY", "0.30", "10"));
    rt.release([busy.conditionId]);
    await new Promise((r) => setTimeout(r, 100));
    expect(subscribed(busy)).toBe(true);
    expect(rt.core.cancel(k, o2.orderID)).toBeNull();
    await waitFor(() => !subscribed(busy), 2_000, "unsubscribe");
    expect(rt.releasing.has(busy.conditionId.toLowerCase())).toBe(false);

    // The next use subscribes again and seeds the book from a fresh snapshot.
    expect(await rt.core.book(tokens(busy)[0]!)).not.toBeNull();
    expect(rt.core.isSubscribed(tokens(busy)[0]!)).toBe(true);
    expect(rt.core.levelSize(tokens(busy)[0]!, "SELL", d("0.52"))).toBe(d("100"));
  });

  it("a restored market that no bot retains is unsubscribed once its open orders are gone", async () => {
    const a = await account();
    const m = market();
    const token = m.tokens[0]!.tokenId;
    const md = new ManualMarketData();
    seedBook(md, m);
    const one = await start([{ market: m, takerDelay: null }], {}, md);
    await one.rt.accounts.createWallet(op(), { accountId: a.accountId, wallet: a.wallet, initialCash: 100n * ONE });
    one.rt.accounts.registerKey(a.key);
    const k = keyOf(one.rt, a);
    const o = await one.rt.core.place(k, limitItem(k, token, "BUY", "0.30", "10"));
    await one.rt.queue.drain();
    await stopRuntime(one.rt);

    const md2 = new ManualMarketData();
    seedBook(md2, m);
    const { rt } = await start([], { keys: [a.key], releaseSweepMs: 20 }, md2);
    await waitFor(() => rt.core.isSubscribed(token), 2_000, "subscribed by the restore");
    await new Promise((r) => setTimeout(r, 100));
    expect(rt.core.isSubscribed(token)).toBe(true);
    expect(rt.core.cancel(keyOf(rt, a), o.orderID)).toBeNull();
    await waitFor(() => !rt.core.isSubscribed(token), 2_000, "unsubscribe");
    expect(rt.releasing.has(m.conditionId.toLowerCase())).toBe(false);
  });

  it("holds a bounded number of finished orders and trades in memory; Postgres keeps them all", async () => {
    const a = await account();
    const m = market();
    const token = m.tokens[0]!.tokenId;
    const md = new ManualMarketData();
    seedBook(md, m);
    const keep = { closedOrders: 2, settledTrades: 1 };
    const one = await start([{ market: m, takerDelay: null }], { keep, trimMs: 20, confirmMs: 0 }, md);
    await one.rt.accounts.createWallet(op(), { accountId: a.accountId, wallet: a.wallet, initialCash: 100n * ONE });
    one.rt.accounts.registerKey(a.key);
    const k = keyOf(one.rt, a);
    const live = (await one.rt.core.place(k, limitItem(k, token, "BUY", "0.30", "10"))).orderID.toLowerCase();
    const closed: string[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await one.rt.core.place(k, limitItem(k, token, "BUY", "0.20", "10"));
      expect(one.rt.core.cancel(k, r.orderID)).toBeNull();
      await one.rt.queue.drain();
      closed.push(r.orderID.toLowerCase());
    }
    const ordersOf = (rt: PaperRuntime) => [...rt.core.orders.values()].filter((x) => x.wallet === a.wallet);
    const tradesOf = (rt: PaperRuntime) => rt.core.trades.filter((t) => t.takerWallet === a.wallet);
    await waitFor(() => ordersOf(one.rt).length === 3, 2_000, "trimmed orders");
    // The oldest go first and a live order always stays, however old.
    expect(ordersOf(one.rt).map((x) => x.id)).toEqual([live, ...closed.slice(2)]);
    for (let i = 0; i < 2; i++) {
      await one.rt.core.place(k, buyItem(k, token, "5.2", "0.60"));
      await one.rt.queue.drain();
    }
    await waitFor(() => tradesOf(one.rt).length === 1, 2_000, "trimmed trades");
    const kept = tradesOf(one.rt)[0]!.id;
    await one.rt.queue.drain();
    await stopRuntime(one.rt);

    const count = async (t: string) =>
      (await h.sql<{ n: number }[]>`select count(*)::int as n from ${h.sql(t)} where address = ${a.wallet}`)[0]!.n;
    expect(await count("paper_orders")).toBe(7);
    expect(await count("paper_trades")).toBe(2);

    // A restart loads the same bounded set.
    const md2 = new ManualMarketData();
    seedBook(md2, m);
    const two = await start([], { keep, keys: [a.key] }, md2);
    expect(ordersOf(two.rt)).toHaveLength(3);
    expect(ordersOf(two.rt)[0]!.id).toBe(live);
    expect(tradesOf(two.rt).map((t) => t.id)).toEqual([kept]);
  });

  it("prunes market rows closed / resolved for > 7 days with no stored order, trade or open position", async () => {
    const a = await account();
    const old = market();
    const young = market();
    const referenced = market();
    const open = market();
    const all = [old, young, referenced, open];
    const md = new ManualMarketData();
    for (const m of all) seedBook(md, m);
    const { rt } = await start(
      all.map((m) => ({ market: m, takerDelay: null })),
      {},
      md,
    );
    await rt.accounts.createWallet(op(), { accountId: a.accountId, wallet: a.wallet, initialCash: 100n * ONE });
    rt.accounts.registerKey(a.key);
    const k = keyOf(rt, a);
    await rt.core.place(k, limitItem(k, referenced.tokens[0]!.tokenId, "BUY", "0.30", "10"));
    for (const m of [old, young, referenced]) rt.exchange.resolve(m.conditionId, m.tokens[0]!.tokenId);
    await rt.queue.drain();
    const age = async (ms: VenueMarket[]) => {
      await h.sql`update paper_markets set updated_at = now() - interval '8 days' where lower(condition_id) = any(${lower(ms)})`;
      await h.sql`update paper_resolutions set resolved_at = now() - interval '8 days' where lower(condition_id) = any(${lower(ms)})`;
    };
    await age([old, referenced, open]);

    const candidates = await pruneCandidates(h.sql);
    expect(candidates).toContain(lower([old])[0]);
    expect(candidates).not.toContain(lower([young])[0]);
    expect(candidates).not.toContain(lower([referenced])[0]);
    expect(candidates).not.toContain(lower([open])[0]);
    expect(await rt.pruneMarkets()).toBeGreaterThanOrEqual(1);
    const left = await h.sql<
      { id: string }[]
    >`select lower(condition_id) as id from paper_markets where lower(condition_id) = any(${lower(all)})`;
    expect(left.map((r) => r.id).sort()).toEqual(lower([young, referenced, open]).sort());

    // The delete re-checks in its transaction: a market referenced since the candidate query stays.
    await age([young]);
    expect(await pruneCandidates(h.sql)).toContain(lower([young])[0]);
    await h.sql`
      insert into paper_positions (address, token_id, condition_id, outcome, outcome_index, size_micros)
      values (${a.wallet}, ${young.tokens[1]!.tokenId}, ${young.conditionId}, 'No', 1, 1000000)`;
    const rows = emptyRows();
    rows.prunes.set(lower([young])[0]!, 7 * 86_400_000);
    await writeRows(h.sql, rt.epoch, rows);
    expect(await h.sql`select 1 from paper_markets where lower(condition_id) = ${lower([young])[0]!}`).toHaveLength(1);
    await h.sql`delete from paper_positions where address = ${a.wallet} and token_id = ${young.tokens[1]!.tokenId}`;

    // A pruned market that changes again gets its row back.
    rt.marketParams([{ market: { ...old, question: "Changed?" }, takerDelay: null }]);
    await rt.queue.drain();
    expect(await h.sql`select 1 from paper_markets where lower(condition_id) = ${lower([old])[0]!}`).toHaveLength(1);
  });
});
