/**
 * Notifications. A Favorite Near Resolution bot holds a position; the shares then leave the wallet outside Astra (a
 * manual sell on polymarket.com), so every periodic reconciliation disagrees. The "Position mismatch" alert is raised
 * once (bot log and notification), not on every run, and arrives on the `notifications` socket channel; mark-one-read
 * and read-all are api-owned and relayed back as events.
 */
import type { Bot, BotLog, LiveAccount, Notification, RtEvent } from "@astra/shared";
import { sql } from "drizzle-orm";
import type { Socket } from "socket.io-client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { connectSocket } from "../integration/helpers.js";
import { Client, FAV_MARKET, RISK, startStack, waitFor, type Stack } from "./harness.js";

let st: Stack;
let c: Client;
let socket: Socket;
const events: RtEvent[] = [];

beforeAll(async () => {
  st = await startStack({ env: { RECONCILE_INTERVAL_MS: "2000" } });
  c = new Client(st);
  socket = await connectSocket(st.api, { cookie: st.cookie });
  socket.on("event", (e: RtEvent) => events.push(e));
  await socket.emitWithAck("subscribe", { channel: "notifications" });
});

afterAll(async () => {
  socket?.close();
  await st?.close();
});

const PARAMS = {
  minProbability: "0.92",
  maxHoursToResolution: "24",
  maxPositionUsd: "25",
  exitBelowPrice: "0.8",
  sideSelection: "favorite_only",
};
const pushed = () =>
  events
    .filter((e) => e.channel === "notifications" && e.event.type === "notification")
    .map((e) => (e.event as { notification: Notification }).notification);
const list = () => c.ok<Notification[]>("GET", "/notifications");

async function mismatchRuns(accountId: string): Promise<number> {
  const rows = await st.api.ctx.db.execute<{ n: string }>(
    sql`select count(*)::text as n from account_reconciliations
        where account_id = ${accountId} and jsonb_array_length(summary -> 'positionMismatches') > 0`,
  );
  return Number(rows[0]!.n);
}

it("a lasting position mismatch notifies once; read, read-all and socket events", async () => {
  const r = await c.createBot(
    {
      name: "Fav notify",
      accountId: st.accountId,
      initialBudget: "100",
      strategyId: "favorite-near-resolution",
      marketIds: [FAV_MARKET],
      params: PARAMS,
      risk: RISK,
    },
    true,
  );
  expect(r.status).toBe(200);
  const id = (r.body as Bot).id;
  await waitFor(async () => expect((await c.bot(id)).metrics.openPositions).toBeGreaterThan(0), 90_000);

  // The shares leave the wallet outside Astra.
  const wallet = (await c.ok<LiveAccount>("GET", `/accounts/${st.accountId}`)).walletAddress as `0x${string}`;
  const wallets = st.endpoints.wallets!;
  const held = wallets.peek(wallet)!.positions;
  expect(held.size).toBe(1);
  const [token, pos] = [...held.entries()][0]!;
  wallets.apply(wallet, token, pos, { shares: -pos.size, cost: -pos.cost, cash: 0n });

  const alert = await waitFor(async () => {
    const x = (await list()).find((n) => n.title === "Position mismatch");
    expect(x).toBeDefined();
    return x!;
  }, 20_000);
  expect(alert).toMatchObject({ severity: "warning", read: false, link: `/accounts/${st.accountId}` });
  expect(alert.message).toMatch(
    /^Bots hold more Yes shares of .+ than the account \([\d.,]+ vs 0\)\. Not corrected automatically\.$/,
  );
  await waitFor(() => expect(pushed().map((n) => n.id)).toContain(alert.id), 5_000);

  // Later runs keep disagreeing without new alerts or bot logs.
  const first = await mismatchRuns(st.accountId);
  await waitFor(async () => expect(await mismatchRuns(st.accountId)).toBeGreaterThanOrEqual(first + 3), 30_000);
  expect((await list()).filter((n) => n.title === "Position mismatch")).toHaveLength(1);
  const warns = (await c.logs(id)).filter((l: BotLog) => l.message.startsWith("Position mismatch:"));
  expect(warns).toHaveLength(1);
  expect(warns[0]).toMatchObject({ level: "WARN", category: "SYSTEM" });

  // Mark one read (idempotent); unknown ids are 404.
  expect((await c.req("POST", `/notifications/${alert.id}/read`)).status).toBe(204);
  expect((await c.req("POST", `/notifications/${alert.id}/read`)).status).toBe(204);
  expect((await list()).find((n) => n.id === alert.id)!.read).toBe(true);
  await waitFor(() => expect(pushed().some((n) => n.id === alert.id && n.read)).toBe(true), 5_000);
  expect((await c.req("POST", `/notifications/${crypto.randomUUID()}/read`)).status).toBe(404);
  expect((await c.req("POST", "/notifications/not-an-id/read")).status).toBe(404);

  // A second alert (kill switch summary), then read-all.
  await c.ok("POST", "/system/kill-switch", { closePositions: false });
  const ks = await waitFor(async () => {
    const x = (await list()).find((n) => n.title === "Kill switch activated");
    expect(x).toBeDefined();
    return x!;
  }, 15_000);
  expect(ks).toMatchObject({ severity: "warning", read: false, message: "1 bot paused, positions kept." });
  await waitFor(() => expect(pushed().map((n) => n.id)).toContain(ks.id), 5_000);
  expect((await c.req("POST", "/notifications/read-all")).status).toBe(204);
  expect((await list()).every((n) => n.read)).toBe(true);
  await waitFor(() => expect(pushed().some((n) => n.id === ks.id && n.read)).toBe(true), 5_000);
  await c.ok("DELETE", "/system/kill-switch");
}, 240_000);
