import { ONE } from "@astra/shared";
import { Registry } from "prom-client";
import { generatePrivateKey } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createDb, type DbHandle } from "../../src/db/client.js";
import { L2Signer } from "../../src/venues/polymarket/auth.js";
import { ClobClient } from "../../src/venues/polymarket/clob.js";
import { OrderSigner, type BuildOrderInput } from "../../src/venues/polymarket/order-signing.js";
import { WorkerPaperVenue } from "../../src/venues/paper/host.js";
import { PaperVenueError } from "../../src/venues/paper/types.js";
import { HttpTransport, ServerClock } from "../../src/venues/transport.js";
import type { SubmitResult, VenueMarket } from "../../src/venues/types.js";
import { TestWsServer, waitFor } from "../../src/venues/ws/test-server.js";
import { cleanupPaper, d, freshMarket, op, paperAccount, type TestAccount } from "./paper-venue-kit.js";
import { silentLog } from "./helpers.js";

/**
 * The paper venue worker behind `WorkerPaperVenue`: RPCs across the thread, crash → suspended →
 * restart on the same port → restore → recovered; a crash inside / right after a commit neither loses an acked
 * order nor leaves a phantom one.
 */

let h: DbHandle;
let md: TestWsServer;
let venue: WorkerPaperVenue;
let registry: Registry;
let a: TestAccount;
let m: VenueMarket;
let clob: ClobClient;
let transport: HttpTransport;
let auth: L2Signer;
let signer: OrderSigner;
const events: { e: string; at: number; v?: unknown }[] = [];

/** Market WS: a book for every subscribed asset. */
function serveBooks(ws: TestWsServer): void {
  ws.onMessage = (conn, text) => {
    let msg: { assets_ids?: string[] };
    try {
      msg = JSON.parse(text) as { assets_ids?: string[] };
    } catch {
      return true; // PING
    }
    const ids = msg.assets_ids ?? [];
    if (ids.length === 0) return true;
    conn.send(
      ids.map((id) => ({
        event_type: "book",
        market: m.conditionId,
        asset_id: id,
        timestamp: String(Date.now()),
        hash: "h",
        bids: [{ price: "0.48", size: "100" }],
        asks: [{ price: "0.52", size: "100" }],
        tick_size: "0.01",
      })),
    );
    return true;
  };
}

beforeAll(async () => {
  h = createDb({ DATABASE_URL: inject("databaseUrl"), DATABASE_POOL_MAX: 4 });
  a = await paperAccount(h.sql);
  m = freshMarket();
  md = await TestWsServer.start();
  serveBooks(md);
  registry = new Registry();
  venue = new WorkerPaperVenue({
    databaseUrl: inject("databaseUrl"),
    host: "127.0.0.1",
    port: 0,
    latency: "off",
    marketWsUrl: md.url,
    rateLimits: false,
    verifySignatures: false,
    confirmMs: 1_000_000,
    log: silentLog,
    registry,
    backoffMs: { min: 50, max: 400 },
    statsIntervalMs: 100,
  });
  venue.on("suspended", (ids) => events.push({ e: "suspended", at: Date.now(), v: ids }));
  venue.on("recovered", (x) => events.push({ e: "recovered", at: Date.now(), v: x }));
  venue.on("down", () => events.push({ e: "down", at: Date.now() }));
  venue.on("up", () => events.push({ e: "up", at: Date.now() }));
  await venue.start();
  expect(await venue.ready(10_000)).toBe(true);
  transport = new HttpTransport({ origin: venue.origin!.clobUrl, service: "clob" });
  clob = new ClobClient({ transport, clock: new ServerClock() });
  auth = new L2Signer(a.key.signer, a.key);
  signer = new OrderSigner({ privateKey: generatePrivateKey(), wallet: a.wallet });
}, 60_000);

afterAll(async () => {
  await venue?.stop();
  await transport?.close();
  await md?.close();
  await cleanupPaper(h.sql, a ? [a.wallet] : [], m ? [m.conditionId] : [], a ? [a.accountId] : []);
  await h.close();
});

const limit = (price: string, size: string): BuildOrderInput => {
  const shares = d(size);
  return {
    tokenId: m.tokens[0]!.tokenId,
    side: "BUY",
    makerAmount: (shares * d(price)) / ONE,
    takerAmount: shares,
    negRisk: false,
    orderType: "GTC",
    timestamp: Date.now(),
  };
};

const place = async (input: BuildOrderInput): Promise<SubmitResult | Error> => {
  try {
    const [r] = await clob.postOrders(auth, [await signer.sign(input)]);
    return r!;
  } catch (err) {
    return err as Error;
  }
};

const dbOrders = async () =>
  h.sql<
    { id: string; status: string; price: bigint }[]
  >`select id, status, price_micros as price from paper_orders where address = ${a.wallet} order by seq`;

/** Waits for the next `recovered` after `from` events. */
async function recovered(from: number): Promise<{ accountIds: string[]; listenAt: number }> {
  await waitFor(() => events.slice(from).some((e) => e.e === "recovered"), 20_000, "recovered");
  return events.slice(from).find((e) => e.e === "recovered")!.v as { accountIds: string[]; listenAt: number };
}

describe("paper venue worker", () => {
  it("serves RPCs across the thread and reports up", async () => {
    expect(venue.origin!.clobUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(venue.origin!.userWsUrl).toBe(`${venue.origin!.clobUrl.replace("http", "ws")}/ws/user`);
    await expect(venue.registerKey(a.key)).rejects.toMatchObject({ code: "unknown_wallet" });
    const create = op();
    const r = await venue.createWallet(create, { accountId: a.accountId, wallet: a.wallet, initialCash: 100n * ONE });
    expect(r).toMatchObject({ kind: "init", cash: 100n * ONE });
    await expect(
      venue.createWallet(
        { ...create, requestHash: "x" },
        { accountId: a.accountId, wallet: a.wallet, initialCash: 1n },
      ),
    ).rejects.toBeInstanceOf(PaperVenueError);
    await venue.registerKey(a.key);
    await venue.registerKey(a.key);
    venue.retain([{ market: m, takerDelay: null }]);
    expect(await venue.balances(a.wallet)).toEqual({ cash: 100n * ONE, pending: 0n });
    expect(await venue.tokenBalances(a.wallet, [m.tokens[0]!.tokenId])).toEqual(new Map([[m.tokens[0]!.tokenId, 0n]]));
    expect(venue.health().up).toBe(true);
    const up = await registry.getSingleMetric("astra_paper_venue_up")!.get();
    expect(up.values[0]!.value).toBe(1);
    // An order over HTTP (the worker's market WS served the book).
    const res = await place(limit("0.40", "10"));
    expect(res).toMatchObject({ ok: true, status: "live" });
    await waitFor(() => (venue.health().details as { openOrders?: number }).openOrders === 1, 5_000, "stats");
  });

  it("an acked order survives a crash; restart: suspended → recovered on the same port after the restore", async () => {
    const acked = await place(limit("0.41", "10"));
    expect(acked).toMatchObject({ ok: true });
    const port = venue.origin!.clobUrl;
    const from = events.length;
    const restarts = venue.health().restarts;
    await venue.crash();
    await waitFor(() => events.slice(from).some((e) => e.e === "suspended"), 5_000, "suspended");
    expect(events.slice(from).find((e) => e.e === "suspended")!.v).toEqual([a.accountId]);
    await expect(venue.balances(a.wallet)).rejects.toMatchObject({ code: "unavailable" });
    const rec = await recovered(from);
    expect(rec.accountIds).toEqual([a.accountId]);
    const info = venue.lastListenInfo!;
    expect(rec.listenAt).toBe(info.listenAt);
    expect(rec.listenAt).toBeGreaterThanOrEqual(info.restoredAt);
    expect(events.slice(from).map((e) => e.e)).toEqual(["down", "suspended", "recovered", "up"]);
    expect(venue.origin!.clobUrl).toBe(port);
    expect(venue.health()).toMatchObject({ up: true, restarts: restarts + 1 });
    // Keys were re-sent with init; the acked order is live in the restored worker.
    const open = await clob.openOrders(auth, {});
    expect(open.map((o) => o.id)).toContain((acked as SubmitResult).orderId!.toLowerCase());
    expect((await dbOrders()).map((o) => o.status)).toEqual(["LIVE", "LIVE"]);
  });

  it("a crash inside the commit: the order is not acked and does not exist after the restart", async () => {
    const before = await dbOrders();
    const from = events.length;
    venue.crashOnNextCommit("inCommit");
    const r = await place(limit("0.42", "10"));
    expect(r instanceof Error || !r.ok).toBe(true);
    await recovered(from);
    expect(await dbOrders()).toEqual(before);
    const open = await clob.openOrders(auth, {});
    expect(open).toHaveLength(before.length);
    expect(open.some((o) => o.price === d("0.42"))).toBe(false);
  });

  it("a crash right after the commit: the unacked order is there after the restart (no phantom, nothing lost)", async () => {
    const before = await dbOrders();
    const from = events.length;
    venue.crashOnNextCommit("afterCommit");
    const r = await place(limit("0.43", "10"));
    expect(r instanceof Error || !r.ok).toBe(true);
    await recovered(from);
    const after = await dbOrders();
    expect(after).toHaveLength(before.length + 1);
    expect(after.at(-1)).toMatchObject({ status: "LIVE", price: d("0.43") });
    const open = await clob.openOrders(auth, {});
    expect(open.map((o) => o.id).sort()).toEqual(after.map((o) => o.id).sort());
  });

  it("a money operation interrupted after its commit replays its stored result after the restart", async () => {
    const dep = op();
    const from = events.length;
    const cash = (await venue.balances(a.wallet)).cash;
    venue.crashOnNextCommit("afterCommit");
    await expect(venue.deposit(dep, a.wallet, 7n * ONE)).rejects.toMatchObject({ code: "unavailable" });
    await recovered(from);
    const r = await venue.deposit(dep, a.wallet, 7n * ONE);
    expect(r).toMatchObject({ opId: dep.opId, kind: "deposit", amount: 7n * ONE, cash: cash + 7n * ONE });
    expect((await venue.balances(a.wallet)).cash).toBe(cash + 7n * ONE);
    await expect(venue.deposit({ ...dep, requestHash: "other" }, a.wallet, 7n * ONE)).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("closeWallet cancels the open orders and drops the keys", async () => {
    await venue.closeWallet(a.wallet);
    expect((await dbOrders()).every((o) => o.status === "CANCELED")).toBe(true);
    await expect(venue.balances(a.wallet)).rejects.toMatchObject({ code: "unknown_wallet" });
    const from = events.length;
    await venue.crash();
    const rec = await recovered(from);
    expect(rec.accountIds).toEqual([]);
  });
});
