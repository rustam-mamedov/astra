/**
 * Paper trading end to end, on the paper venue the engine really runs (`PAPER_ENABLED=true`,
 * `createPaperVenue` → `WorkerPaperVenue`: the worker thread on a free port, its store in Postgres, real signature
 * checks, fed by the sim replay's market data): a paper account with $10,000, a paper bot quoting on it, fills from
 * the external book, and books that add up — the bot's, the account's and the venue's. The live sim account next
 * to it is untouched. Then the worker dies under a running paper bot (right after a commit, a plain thread kill, and
 * again as soon as its successor listens): the bot keeps trading once the venue recovers, with no untracked order and
 * no balance mismatch. Last, an engine restart: the live bots resume first, the paper ones once their account's start-up
 * run is done.
 */
import { randomUUID } from "node:crypto";
import { fromDec, type Account, type Bot, type Order, type Page, type Trade } from "@astra/shared";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { KEYS } from "../../src/bus/keys.js";
import { WorkerPaperVenue } from "../../src/venues/paper/host.js";
import { Client, MM_MARKET, mmInput, startStack, waitFor, type Stack } from "../e2e/harness.js";

let st: Stack;
let c: Client;
beforeAll(async () => {
  st = await startStack({ env: { PAPER_ENABLED: "true", PAPER_VENUE_PORT: "0" } });
  c = new Client(st);
});
afterAll(() => st?.close({ clean: true }));

const account = (id: string) => c.ok<Account>("GET", `/accounts/${id}`);

/** Net cash of the fills: − (amount + fee) per BUY, + (amount − fee) per SELL. */
const cashFlow = (trades: Trade[]) =>
  trades.reduce(
    (sum, t) => sum + (t.side === "BUY" ? -(fromDec(t.amount) + fromDec(t.fee)) : fromDec(t.amount) - fromDec(t.fee)),
    0n,
  );

it("publishes the paper state for the api", async () => {
  await waitFor(async () =>
    expect(JSON.parse((await st.redis.get(KEYS.enginePaper)) ?? "null")).toEqual({
      paperEnabled: true,
      takerDelayMs: 150,
      takerDelaySource: "config",
    }),
  );
});

it("a paper account ($10k) → a paper bot → fills on the paper venue → consistent balances", async () => {
  const live = await account(st.accountId);
  const created = await c.ok<Account>(
    "POST",
    "/accounts/paper",
    { name: "Paper main", initialBalance: "10000" },
    randomUUID(),
  );
  expect(created).toMatchObject({ kind: "paper", realCash: "10000" });
  const pa = created.id;
  await waitFor(
    async () =>
      expect(await account(pa)).toMatchObject({ status: "connected", realCash: "10000", unallocated: "10000" }),
    15_000,
  );

  const r = await c.createBot(mmInput(pa, "Paper MM"), true);
  expect(r.status).toBe(200);
  const bot = r.body as Bot;
  expect(bot).toMatchObject({ mode: "paper", accountId: pa, status: "running" });

  await waitFor(async () => expect((await c.bot(bot.id)).metrics.openOrders).toBeGreaterThan(0), 30_000);
  await waitFor(async () => expect((await c.trades(bot.id)).length).toBeGreaterThan(0), 150_000);

  await c.ok("POST", `/bots/${bot.id}/pause`, {});
  await waitFor(async () => expect((await c.bot(bot.id)).metrics.openOrders).toBe(0));

  const [open, history, trades] = await Promise.all([
    c.ok<Page<Order>>("GET", `/bots/${bot.id}/orders?scope=open&limit=200`),
    c.ok<Page<Order>>("GET", `/bots/${bot.id}/orders?scope=history&limit=200`),
    c.trades(bot.id),
  ]);
  const orderIds = new Set([...open.items, ...history.items].map((o) => o.id));
  expect([...open.items, ...history.items].every((o) => o.botId === bot.id && o.marketId === MM_MARKET)).toBe(true);
  expect(trades.every((t) => t.botId === bot.id && t.orderId !== undefined && orderIds.has(t.orderId))).toBe(true);
  const flow = cashFlow(trades);

  // The bot's books add up from its fills; the account's virtual cash is the venue's (synced) and matches them too.
  await waitFor(async () => {
    const b = await c.bot(bot.id);
    expect(b.metrics.tradesCount).toBe(trades.length);
    expect(fromDec(b.metrics.cash)).toBe(fromDec(b.metrics.capital) + flow);
    const a = await account(pa);
    expect(fromDec(a.realCashEffective)).toBe(10_000_000_000n + flow);
    expect(fromDec(a.unallocated)).toBe(9_900_000_000n);
  }, 20_000);

  // Virtual transfers move the account's cash at once and keep the bots' budgets.
  expect(await c.ok<Account>("POST", `/accounts/${pa}/paper/deposit`, { amount: "500" }, randomUUID())).toMatchObject({
    unallocated: "10400",
  });
  expect(await c.ok<Account>("POST", `/accounts/${pa}/paper/withdraw`, { amount: "200" }, randomUUID())).toMatchObject({
    unallocated: "10200",
  });
  const over = await c.req("POST", `/accounts/${pa}/paper/withdraw`, { amount: "10201" }, randomUUID());
  expect(over.status).toBeGreaterThanOrEqual(400);

  // The activity feed carries the mode; the live account saw none of it.
  const items = (
    await c.ok<{ items: { botId: string; mode: string }[] }>("GET", "/overview/activity?limit=200&scope=paper")
  ).items;
  expect(items.some((i) => i.botId === bot.id && i.mode === "paper")).toBe(true);
  const liveNow = await account(st.accountId);
  expect([liveNow.realCash, liveNow.unallocated]).toEqual([live.realCash, live.unallocated]);
}, 240_000);

it("a paper bot survives paper venue worker crashes: orders reconciled, no untracked order, no balance mismatch", async () => {
  const v = st.kernel.paper;
  expect(v).toBeInstanceOf(WorkerPaperVenue);
  const venue = v as WorkerPaperVenue;
  const db = st.api.ctx.db;

  const created = await c.ok<Account>(
    "POST",
    "/accounts/paper",
    { name: "Paper crash", initialBalance: "5000" },
    randomUUID(),
  );
  const pa = created.id;
  await waitFor(
    async () => expect(await account(pa)).toMatchObject({ status: "connected", unallocated: "5000" }),
    15_000,
  );
  const r = await c.createBot(mmInput(pa, "Paper MM crash"), true);
  expect(r.status).toBe(200);
  const bot = r.body as Bot;
  await waitFor(async () => expect((await c.bot(bot.id)).metrics.openOrders).toBeGreaterThan(0), 30_000);

  /** Orders resting on the venue for this wallet that the engine does not track as open (must stay empty). */
  const untracked = async () =>
    db.execute<{ id: string }>(sql`
      select p.id from paper_orders p
      where p.address = (select address from paper_wallets where account_id = ${pa}) and p.status in ('LIVE', 'DELAYED')
        and not exists (
          select 1 from orders o where o.exchange_order_id = p.id and o.status in ('open', 'partially_filled')
        )`);

  // While the venue is down, the account stays suspended — also when the next worker dies during the recovery.
  const core = (st.kernel as unknown as { trading: { core: { accounts: Map<string, { suspended: boolean }> } } })
    .trading.core;
  let tradedWhileDown = 0;
  const monitor = setInterval(() => {
    if (!venue.health().up && core.accounts.get(pa)?.suspended === false) tradedWhileDown++;
  }, 10);
  const crashAgainOnRecovery = async () => {
    const off = venue.on("recovered", () => {
      off();
      void venue.crash();
    });
    await venue.crash();
  };
  const crashes: Array<[number, () => Promise<void> | void]> = [
    [1, () => venue.crashOnNextCommit("afterCommit")],
    [1, () => venue.crash()],
    [2, crashAgainOnRecovery],
  ];
  for (const [n, crash] of crashes) {
    const restarts = venue.health().restarts;
    await crash();
    await waitFor(() => expect(venue.health()).toMatchObject({ up: true, restarts: restarts + n }), 60_000);
    expect(tradedWhileDown).toBe(0);
    const recoveredAt = venue.lastListenInfo!.listenAt;
    // The bot quotes again after the recovery run: new orders, still running, the account untouched.
    await waitFor(async () => {
      const orders = await c.ok<Page<Order>>("GET", `/bots/${bot.id}/orders?scope=open&limit=200`);
      expect(orders.items.some((o) => Date.parse(o.createdAt) > recoveredAt)).toBe(true);
    }, 60_000);
    expect(await c.bot(bot.id)).toMatchObject({ status: "running" });
    expect(await account(pa)).toMatchObject({ status: "connected" });
    await waitFor(async () => expect(await untracked()).toHaveLength(0), 20_000);
  }
  clearInterval(monitor);
  expect(tradedWhileDown).toBe(0);

  // Fills after the crashes too, then a pause: nothing left open on either side, and the books add up.
  const before = (await c.trades(bot.id)).length;
  await waitFor(async () => expect((await c.trades(bot.id)).length).toBeGreaterThan(before), 150_000);
  await c.ok("POST", `/bots/${bot.id}/pause`, {});
  await waitFor(async () => expect((await c.bot(bot.id)).metrics.openOrders).toBe(0));
  await waitFor(async () => {
    const live = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from paper_orders where address = (select address from paper_wallets where account_id = ${pa}) and status in ('LIVE', 'DELAYED')`,
    );
    expect(live[0]!.n).toBe(0);
  }, 20_000);
  const history = await c.ok<Page<Order>>("GET", `/bots/${bot.id}/orders?scope=history&limit=200`);
  expect(history.items.every((o) => ["filled", "cancelled", "rejected"].includes(o.status))).toBe(true);
  const trades = await c.trades(bot.id);
  const flow = cashFlow(trades);
  await waitFor(async () => {
    const b = await c.bot(bot.id);
    expect(b.metrics.tradesCount).toBe(trades.length);
    expect(fromDec(b.metrics.cash)).toBe(fromDec(b.metrics.capital) + flow);
    const a = await account(pa);
    expect(a.status).toBe("connected");
    expect(fromDec(a.realCashEffective)).toBe(5_000_000_000n + flow);
    expect(fromDec(a.unallocated)).toBe(4_900_000_000n);
  }, 20_000);
  expect(await c.ok<unknown[]>("GET", `/accounts/${pa}/unattributed-positions`)).toEqual([]);
  const logs = await c.logs(bot.id);
  expect(logs.filter((l) => /unattributed/i.test(l.message))).toEqual([]);
}, 400_000);

it("an engine restart resumes the live bots first, then reconciles the paper accounts and resumes their bots", async () => {
  const created = await c.ok<Account>(
    "POST",
    "/accounts/paper",
    { name: "Paper restart", initialBalance: "2000" },
    randomUUID(),
  );
  const pa = created.id;
  await waitFor(
    async () => expect(await account(pa)).toMatchObject({ status: "connected", unallocated: "2000" }),
    15_000,
  );
  const [p, l] = await Promise.all([
    c.createBot(mmInput(pa, "Paper MM restart"), true),
    c.createBot(mmInput(st.accountId, "Live MM restart"), true),
  ]);
  expect([p.status, l.status]).toEqual([200, 200]);
  const paperBot = p.body as Bot;
  const liveBot = l.body as Bot;
  await waitFor(async () => {
    expect((await c.bot(paperBot.id)).metrics.openOrders).toBeGreaterThan(0);
    expect((await c.bot(liveBot.id)).metrics.openOrders).toBeGreaterThan(0);
  }, 30_000);

  const restartedAt = Date.now();
  await st.restartEngine(1_000);
  const resumedAt = async (id: string) =>
    waitFor(async () => {
      const x = (await c.logs(id)).find((y) => y.event === "restart_resumed" && Date.parse(y.ts) >= restartedAt);
      expect(x).toBeDefined();
      return Date.parse(x!.ts);
    }, 30_000);
  const [paperAt, liveAt] = await Promise.all([resumedAt(paperBot.id), resumedAt(liveBot.id)]);
  // The live bot never waits for a paper start-up run; the paper bot resumes only after its account's.
  expect(liveAt).toBeLessThanOrEqual(paperAt);
  const runs = await st.api.ctx.db.execute<{ summary: { trigger: string }; ms: number }>(
    sql`select summary, (extract(epoch from ts) * 1000)::float8 as ms from account_reconciliations
        where account_id = ${pa} and ts >= ${new Date(restartedAt).toISOString()}::timestamptz`,
  );
  expect(runs.some((r) => r.summary.trigger === "startup" && r.ms <= paperAt)).toBe(true);

  await waitFor(async () => {
    const orders = await c.ok<Page<Order>>("GET", `/bots/${paperBot.id}/orders?scope=open&limit=200`);
    expect(orders.items.some((o) => Date.parse(o.createdAt) > paperAt)).toBe(true);
  }, 60_000);
  expect(await c.bot(paperBot.id)).toMatchObject({ status: "running" });
  expect(await c.bot(liveBot.id)).toMatchObject({ status: "running" });
  expect(await account(pa)).toMatchObject({ status: "connected" });
  await Promise.all([c.ok("POST", `/bots/${paperBot.id}/pause`, {}), c.ok("POST", `/bots/${liveBot.id}/pause`, {})]);
}, 180_000);
