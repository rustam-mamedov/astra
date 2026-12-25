/**
 * The engine restarts in the middle of trading while the sim exchange keeps running (orders rest and fill while
 * nobody listens). The start-up reconciliation adopts the resting orders and books the fills missed during the
 * downtime once; the bot resumes with `Resumed after platform restart (…)` and the "Platform restarted" notification.
 */
import type { LiveAccount, Notification } from "@astra/shared";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Client, mmInput, startStack, waitFor, type Stack } from "./harness.js";

let st: Stack;
let c: Client;
beforeAll(async () => {
  st = await startStack();
  c = new Client(st);
});
afterAll(() => st?.close());

const db = () => st.api.ctx.db;

/** Σ bought − Σ sold shares of the bot's fills, per token (every fill row once: the table is unique per trade leg). */
async function booked(botId: string): Promise<Map<string, bigint>> {
  const rows = await db().execute<{ token_id: string; net: string }>(
    sql`select token_id, sum(case when side = 'BUY' then shares_micros else -shares_micros end)::text as net
        from trades where bot_id = ${botId} and kind = 'fill' and settlement_status <> 'failed' group by token_id`,
  );
  return new Map(rows.map((r) => [r.token_id, BigInt(r.net)]));
}

async function openPositions(botId: string): Promise<Map<string, bigint>> {
  const rows = await db().execute<{ token_id: string; shares: string }>(
    sql`select token_id, shares_micros::text as shares from positions where bot_id = ${botId} and status = 'open'`,
  );
  return new Map(rows.map((r) => [r.token_id, BigInt(r.shares)]));
}

it("restart mid-trading: reconciliation, resume log, notification, no double fills", async () => {
  const r = await c.createBot(mmInput(st.accountId, "MM restart"), true);
  expect(r.status).toBe(200);
  const id = (r.body as { id: string }).id;
  await waitFor(async () => {
    const b = await c.bot(id);
    expect(b.metrics.openOrders).toBeGreaterThan(0);
    expect(b.metrics.tradesCount).toBeGreaterThan(0);
  }, 60_000);
  const before = (await c.trades(id)).length;

  // Down for a couple of seconds (under the 10 s heartbeat window, so the quotes keep resting): the market keeps
  // trading into them.
  await st.restartEngine(2_000);

  // Resumed with the reconciled counts.
  const resumed = await waitFor(async () => {
    const l = (await c.logs(id)).find((x) => x.event === "restart_resumed");
    expect(l).toBeDefined();
    return l!;
  }, 30_000);
  expect(resumed).toMatchObject({ level: "INFO", category: "SYSTEM" });
  expect(resumed.message).toMatch(/^Resumed after platform restart \(reconciled \d+ open orders?, \d+ positions?\)$/);
  expect((await c.bot(id)).status).toBe("running");

  const n = await waitFor(async () => {
    const x = (await c.ok<Notification[]>("GET", "/notifications")).find((y) => y.title === "Platform restarted");
    expect(x).toBeDefined();
    return x!;
  }, 10_000);
  expect(n).toMatchObject({
    severity: "info",
    message: "Running bots were resumed and reconciled with the exchange.",
    link: `/bots/${id}`,
  });

  // The start-up reconciliation of the account was recorded.
  const rows = await db().execute<{
    summary: { trigger: string; venueOpenOrders: number; tradesSeen: number; unattributedOrders: string[] };
  }>(sql`select summary from account_reconciliations where account_id = ${st.accountId}`);
  const startup = rows.map((x) => x.summary).find((x) => x.trigger === "startup");
  expect(startup).toMatchObject({ unattributedOrders: [] });
  expect(startup!.tradesSeen).toBeGreaterThan(0);

  // Trading goes on after the restart.
  await waitFor(async () => {
    expect((await c.bot(id)).metrics.openOrders).toBeGreaterThan(0);
    expect((await c.trades(id)).length).toBeGreaterThan(before);
  }, 60_000);

  // No fill booked twice: once the bot is paused (orders cancelled), the wallet on the exchange, the bot's fills and
  // its open positions agree token by token (the bot is the wallet's only trader).
  await c.ok("POST", `/bots/${id}/pause`, {});
  const wallet = (await c.ok<LiveAccount>("GET", `/accounts/${st.accountId}`)).walletAddress as `0x${string}`;
  await waitFor(async () => {
    expect((await c.bot(id)).metrics.openOrders).toBe(0);
    const fills = await booked(id);
    const pos = await openPositions(id);
    expect(fills.size).toBeGreaterThan(0);
    for (const [token, net] of fills) {
      expect(pos.get(token) ?? 0n).toBe(net);
      expect(st.endpoints.wallets!.shares(wallet, token)).toBe(net);
    }
  }, 15_000);
}, 240_000);
