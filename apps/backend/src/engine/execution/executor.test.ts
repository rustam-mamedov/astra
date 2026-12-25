import type { lookup as dnsLookup } from "node:dns";
import { chmod, readdir, readFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONTRACTS } from "../../venues/polymarket/constants.js";
import { orderHash } from "../../venues/polymarket/order-signing.js";
import type { Hex, OrderWire } from "../../venues/types.js";
import type { CancelOutcome, SignedMsg, SubmitIntent } from "../ports.js";
import { captureLogger, collect, execFixture, type ExecFixture } from "./__fixtures__/exec-fixture.js";
import { cachedLookup, originOf } from "./executor.js";
import { InlineExecutionPool, type InlinePoolOptions } from "./inline.js";
import { readJournal, workerDir, type JournalEntry } from "./journal.js";

/**
 * Executor behaviour through `InlineExecutionPool` against the local fake CLOB, which
 * independently checks the L2 HMAC, the ERC-7739 signature and `orderID` = EIP-712 hash.
 */

let fx: ExecFixture;
let pools: InlineExecutionPool[] = [];
let log: ReturnType<typeof captureLogger>;

beforeEach(async () => {
  fx = await execFixture();
  log = captureLogger();
});
afterEach(async () => {
  await Promise.all(pools.map((p) => p.close()));
  pools = [];
  await fx.stop();
});

async function inline(over: Partial<InlinePoolOptions> = {}): Promise<InlineExecutionPool> {
  const pool = new InlineExecutionPool({
    clobUrl: fx.fake.url,
    journalRoot: fx.root,
    keepAliveMs: 0,
    connections: 2,
    logger: log.logger,
    ...over,
  });
  pools.push(pool);
  await pool.start();
  pool.setAccount(fx.keys);
  return pool;
}

const submit = (pool: InlineExecutionPool, intents: SubmitIntent[]) => {
  const c = collect();
  pool.submit(intents, c.cb);
  return c;
};

const posted = (path = "/order") => fx.fake.requests.filter((r) => r.method === "POST" && r.path === path);

const hashOfWire = (o: OrderWire): Hex =>
  orderHash(
    {
      salt: o.salt,
      maker: o.maker,
      signer: o.signer,
      tokenId: BigInt(o.tokenId),
      makerAmount: BigInt(o.makerAmount),
      takerAmount: BigInt(o.takerAmount),
      side: o.side,
      signatureType: o.signatureType,
      timestamp: BigInt(o.timestamp),
      metadata: o.metadata,
      builder: o.builder,
    },
    CONTRACTS.exchange,
  );

async function journal(): Promise<JournalEntry[]> {
  const out: JournalEntry[] = [];
  for await (const e of readJournal(fx.root)) out.push(e);
  return out;
}

async function journalText(): Promise<string> {
  const dir = workerDir(fx.root, 0);
  const files = await readdir(dir).catch(() => [] as string[]);
  return (await Promise.all(files.map((f) => readFile(join(dir, f), "utf8")))).join("");
}

async function closedPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  await new Promise((r) => srv.close(r));
  return port;
}

describe("submit", () => {
  it("single order: onSigned before onResult, hash = orderHash(posted body) = venue orderID, timings ordered", async () => {
    const pool = await inline();
    const intent = fx.intent();
    const c = submit(pool, [intent]);
    const { outcomes, timings } = await c.result;
    expect(c.events).toEqual([`signed:${intent.clientOrderId}`, "result"]);
    const o = outcomes[0]!;
    expect(o.ok && o.result.ok).toBe(true);
    const req = posted();
    expect(req).toHaveLength(1);
    const body = JSON.parse(req[0]!.body!) as { order: OrderWire; owner: string };
    const signed = c.signed[0]!;
    expect(hashOfWire(body.order)).toBe(signed.orderHash);
    expect(o.ok && o.result.orderId?.toLowerCase()).toBe(signed.orderHash.toLowerCase());
    expect(signed.salt).toBe(body.order.salt);
    expect(String(signed.signedTs)).toBe(body.order.timestamp);
    expect(signed.makerAmount).toBe(5_000_000n);
    expect(signed.takerAmount).toBe(10_000_000n);
    expect(timings.tSignedNs).toBeGreaterThan(intent.tDecisionNs);
    expect(timings.tSentNs).toBeGreaterThan(timings.tSignedNs);
    expect(timings.tRespNs).toBeGreaterThan(timings.tSentNs);
    expect(fx.fake.orders.has(signed.orderHash.toLowerCase())).toBe(true);
  });

  it("batch: one POST /orders, outcomes in intent order, one journal line per order", async () => {
    const pool = await inline();
    const intents = [
      fx.intent(),
      fx.intent({ side: "SELL", tokenId: fx.intent().tokenId, priceMicros: 610_000n }),
      fx.intent({ priceMicros: 420_000n }),
    ];
    const c = submit(pool, intents);
    const { outcomes } = await c.result;
    expect(c.events).toEqual([...intents.map((i) => `signed:${i.clientOrderId}`), "result"]);
    expect(outcomes.map((o) => o.clientOrderId)).toEqual(intents.map((i) => i.clientOrderId));
    expect(outcomes.every((o) => o.ok && o.result.ok)).toBe(true);
    expect(posted("/orders")).toHaveLength(1);
    const items = JSON.parse(posted("/orders")[0]!.body!) as { order: OrderWire }[];
    expect(items.map((i) => hashOfWire(i.order))).toEqual(c.signed.map((s) => s.orderHash));
    outcomes.forEach((o, i) =>
      expect(o.ok && o.result.orderId?.toLowerCase()).toBe(c.signed[i]!.orderHash.toLowerCase()),
    );

    const entries = await journal();
    expect(entries.map((e) => e.clientOrderId)).toEqual(intents.map((i) => i.clientOrderId));
    entries.forEach((e, i) => {
      expect(e).toMatchObject({
        v: 1,
        botId: "bot-1",
        accountId: "acc-1",
        orderHash: c.signed[i]!.orderHash,
        signedTs: c.signed[i]!.signedTs,
      });
      // The posted item minus `owner` (the API key id stays out of the files).
      const { owner, ...rest } = items[i] as Record<string, unknown>;
      expect(owner).toBe(fx.keys.creds.apiKey);
      expect(e.body).toEqual(rest);
      expect(Math.abs(e.intentTs - Date.now())).toBeLessThan(5_000);
    });
  });

  it("rejects mixed-account and oversized batches without sending", async () => {
    const pool = await inline();
    const mixed = submit(pool, [fx.intent(), fx.intent({ accountId: "acc-2" })]);
    const r1 = await mixed.result;
    expect(r1.outcomes.map((o) => o.ok)).toEqual([true, false]);
    const big = submit(
      pool,
      Array.from({ length: 16 }, () => fx.intent()),
    );
    const r2 = await big.result;
    expect(r2.outcomes.every((o) => !o.ok && o.error.kind === "validation" && !o.lost)).toBe(true);
    expect(big.signed).toEqual([]);
    expect(posted("/orders")).toHaveLength(0);
  });

  it("an unknown account or a bad tick is a validation outcome, nothing is sent", async () => {
    const pool = await inline();
    const c = submit(pool, [fx.intent({ accountId: "nope" })]);
    const { outcomes } = await c.result;
    expect(outcomes[0]).toMatchObject({ ok: false, lost: false });
    expect(!outcomes[0]!.ok && outcomes[0]!.error.kind).toBe("validation");
    const bad = submit(pool, [fx.intent({ priceMicros: 505_000n })]);
    expect((await bad.result).outcomes[0]!.ok).toBe(false);
    expect(posted()).toHaveLength(0);
  });

  it("stamps BUILDER_CODE into the signed order", async () => {
    const builder = `0x${"5e".repeat(32)}` as Hex;
    const pool = await inline({ builder });
    const c = submit(pool, [fx.intent()]);
    const { outcomes } = await c.result;
    expect(outcomes[0]!.ok && outcomes[0]!.result.ok).toBe(true);
    const body = JSON.parse(posted()[0]!.body!) as { order: OrderWire };
    expect(body.order.builder).toBe(builder);
  });

  it("passes the rate-limit headers and a 429 through as a rejected result", async () => {
    const pool = await inline();
    fx.fake.fail("POST /order", {
      status: 429,
      headers: { "retry-after": "2", "poly-ratelimit-remaining": "0" },
      body: { error: "Too Many Requests" },
    });
    const c = submit(pool, [fx.intent()]);
    const { outcomes, rateLimit } = await c.result;
    const o = outcomes[0]!;
    expect(o.ok && !o.result.ok && o.result.error?.kind).toBe("rate_limit");
    expect(rateLimit).toMatchObject({ remaining: 0, retryAfterMs: 2_000 });
  });

  it("a failed journal write sends nothing and reports a known failure", async () => {
    const pool = await inline();
    await chmod(workerDir(fx.root, 0), 0o500);
    try {
      const c = submit(pool, [fx.intent()]);
      const { outcomes } = await c.result;
      expect(outcomes[0]).toMatchObject({ ok: false, lost: false });
      expect(c.signed).toEqual([]);
      expect(posted()).toHaveLength(0);
    } finally {
      await chmod(workerDir(fx.root, 0), 0o700);
    }
  });
});

const refusedItem = (errorMsg: string) => ({
  success: false,
  errorMsg,
  orderID: "",
  status: "",
  makingAmount: "",
  takingAmount: "",
  transactionsHashes: [],
  tradeIDs: [],
});

describe("order timed out", () => {
  it("retries a 500 `order timed out` once with the identical body", async () => {
    const pool = await inline();
    fx.fake.fail("POST /order", { status: 500, body: { error: "order timed out" } });
    const c = submit(pool, [fx.intent()]);
    const { outcomes } = await c.result;
    expect(outcomes[0]!.ok && outcomes[0]!.result.ok).toBe(true);
    const req = posted();
    expect(req).toHaveLength(2);
    expect(req[1]!.body).toBe(req[0]!.body);
    expect(c.events.filter((e) => e.startsWith("signed"))).toHaveLength(1);
    expect(log.lines.some((l) => l.includes("retrying once"))).toBe(true);
  });

  it("retries timed-out items of a batch, and only once", async () => {
    const pool = await inline();
    const item = refusedItem("order timed out");
    fx.fake.fail("POST /orders", { status: 200, body: [item, item] }, 2);
    const c = submit(pool, [fx.intent(), fx.intent()]);
    const { outcomes } = await c.result;
    expect(posted("/orders")).toHaveLength(2);
    expect(posted("/orders")[1]!.body).toBe(posted("/orders")[0]!.body);
    for (const o of outcomes) expect(o.ok && o.result.error?.reason).toBe("order_timed_out");
  });

  it("a second `order timed out` is a known rejection, not lost", async () => {
    const pool = await inline();
    fx.fake.fail("POST /order", { status: 500, body: { error: "order timed out" } }, 2);
    const { outcomes } = await submit(pool, [fx.intent()]).result;
    expect(outcomes[0]).toMatchObject({ ok: false, lost: false });
    expect(!outcomes[0]!.ok && outcomes[0]!.error.reason).toBe("order_timed_out");
    expect(posted()).toHaveLength(2);
  });

  it("the second copy is refused as a duplicate: the first one is live, so the outcome is unknown", async () => {
    const pool = await inline();
    fx.fake.fail("POST /order", { status: 500, body: { error: "order timed out" }, accept: true });
    const c = submit(pool, [fx.intent()]);
    const { outcomes } = await c.result;
    expect(fx.fake.orders.has(c.signed[0]!.orderHash.toLowerCase())).toBe(true);
    expect(posted()).toHaveLength(2);
    expect(outcomes[0]).toMatchObject({ ok: false, lost: true, error: { reason: "duplicated" } });
  });

  it("any other refusal of the second copy leaves the outcome unknown too", async () => {
    const pool = await inline();
    const second = [
      { status: 400, body: { error: "not enough balance / allowance" } },
      { status: 429, body: { error: "Too Many Requests" } },
      { status: 425, body: {} },
      { status: 502, body: { error: "bad gateway" } },
    ];
    for (const fault of second) {
      fx.fake.fail("POST /order", { status: 500, body: { error: "order timed out" }, accept: true });
      fx.fake.fail("POST /order", fault);
      const { outcomes } = await submit(pool, [fx.intent()]).result;
      expect(outcomes[0], `second answer ${fault.status}`).toMatchObject({ ok: false, lost: true });
    }
    expect(posted()).toHaveLength(2 * second.length);
  });

  it("a batch: only the refused second copies are unknown, a refusal of a first copy stays definite", async () => {
    const pool = await inline();
    const [timedOut, noBalance] = [refusedItem("order timed out"), refusedItem("not enough balance / allowance")];
    fx.fake.fail("POST /orders", { status: 200, body: [timedOut, noBalance, timedOut, timedOut] });
    fx.fake.fail("POST /orders", { status: 200, body: [noBalance, timedOut, refusedItem("Duplicated")] });
    const intents = [fx.intent(), fx.intent(), fx.intent(), fx.intent()];
    const { outcomes } = await submit(pool, intents).result;
    expect(posted("/orders").map((r) => (JSON.parse(r.body!) as unknown[]).length)).toEqual([4, 3]);
    expect(outcomes.map((o) => o.clientOrderId)).toEqual(intents.map((i) => i.clientOrderId));
    expect(outcomes[0]).toMatchObject({ ok: false, lost: true, error: { kind: "balance" } });
    expect(outcomes[1]).toMatchObject({ ok: true, result: { ok: false, error: { kind: "balance" } } });
    expect(outcomes[2]).toMatchObject({ ok: true, result: { ok: false, error: { reason: "order_timed_out" } } });
    expect(outcomes[3]).toMatchObject({ ok: false, lost: true, error: { reason: "duplicated" } });
  });

  it("the second copy never leaves the machine: that says nothing about the first one", async () => {
    const port = await closedPort();
    // Answers one order with `order timed out`, then stops listening: the retry cannot connect.
    let orders = 0;
    const server = createHttpServer((req, res) => {
      res.setHeader("connection", "close");
      if (req.method !== "POST") return void res.end(String(Math.floor(Date.now() / 1000)));
      orders++;
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "order timed out" }));
      server.close();
    });
    await new Promise<void>((ok) => server.listen(port, "127.0.0.1", ok));
    const pool = await inline({ clobUrl: `http://127.0.0.1:${port}`, keepAliveMs: 0 });
    const { outcomes } = await submit(pool, [fx.intent()]).result;
    expect(orders).toBe(1);
    expect(log.lines.some((l) => l.includes("retrying once"))).toBe(true);
    expect(outcomes[0]).toMatchObject({ ok: false, lost: true, error: { kind: "network", reason: null } });
  });
});

describe("lost / resend", () => {
  it("connection dropped after the venue stored the order → lost; resend posts the identical body", async () => {
    const pool = await inline();
    fx.fake.fail("POST /order", { destroy: true, accept: true });
    const intent = fx.intent();
    const c = submit(pool, [intent]);
    const { outcomes } = await c.result;
    expect(outcomes[0]).toMatchObject({ ok: false, lost: true });
    expect(fx.fake.orders.has(c.signed[0]!.orderHash.toLowerCase())).toBe(true);

    const r = collect();
    pool.resend("acc-1", "bot-1", intent.clientOrderId, r.cb);
    const res = await r.result;
    expect(r.events).toEqual([`signed:${intent.clientOrderId}`, "result"]);
    expect(r.signed[0]).toEqual(c.signed[0]);
    const req = posted();
    expect(req).toHaveLength(2);
    expect(req[1]!.body).toBe(req[0]!.body);
    // The venue already has it: a known outcome (duplicated), found by hash in reconciliation.
    expect(res.outcomes[0]!.ok && res.outcomes[0]!.result.error?.reason).toBe("duplicated");
  });

  it("resend finds the entry in the files after a restart; unknown ids and other accounts are validation errors", async () => {
    const first = await inline();
    fx.fake.fail("POST /order", { destroy: true, accept: false });
    const intent = fx.intent();
    const c = submit(first, [intent]);
    expect((await c.result).outcomes[0]).toMatchObject({ ok: false, lost: true });
    await first.close();

    const second = await inline();
    const r = collect();
    second.resend("acc-1", "bot-1", intent.clientOrderId, r.cb);
    const res = await r.result;
    expect(res.outcomes[0]!.ok && res.outcomes[0]!.result.ok).toBe(true);
    expect(posted()[1]!.body).toBe(posted()[0]!.body);

    const missing = collect();
    second.resend("acc-1", "bot-1", "never-sent", missing.cb);
    expect((await missing.result).outcomes[0]).toMatchObject({ ok: false, lost: false });
    const other = collect();
    second.resend("acc-2", "bot-1", intent.clientOrderId, other.cb);
    expect((await other.result).outcomes[0]).toMatchObject({ ok: false, lost: false });
    expect(missing.signed).toEqual([]);
  });

  it("connection refused → network failure that never reached the venue (not lost)", async () => {
    const pool = await inline({ clobUrl: `http://127.0.0.1:${await closedPort()}` });
    const c = submit(pool, [fx.intent()]);
    const { outcomes, timings } = await c.result;
    expect(outcomes[0]).toMatchObject({ ok: false, lost: false });
    expect(!outcomes[0]!.ok && outcomes[0]!.error.kind).toBe("network");
    expect(timings.tSentNs).toBe(0n);
    expect(log.lines.some((l) => l.includes("keep-alive failed"))).toBe(true);
  });

  it("a 5xx other than `order timed out` after sending is lost, not retried", async () => {
    const pool = await inline();
    fx.fake.fail("POST /order", { status: 502, body: { error: "bad gateway" }, accept: true });
    const { outcomes } = await submit(pool, [fx.intent()]).result;
    expect(outcomes[0]).toMatchObject({ ok: false, lost: true });
    expect(posted()).toHaveLength(1);
  });

  it("a 408 (a proxy gave up waiting for the venue) is lost, not a refusal: single and batch", async () => {
    const pool = await inline();
    fx.fake.fail("POST /order", { status: 408, body: "Request Timeout", accept: true });
    fx.fake.fail("POST /orders", { status: 408, body: "Request Timeout", accept: true });
    for (const intents of [[fx.intent()], [fx.intent(), fx.intent()]]) {
      const { outcomes } = await submit(pool, intents).result;
      expect(outcomes).toHaveLength(intents.length);
      for (const o of outcomes) expect(o).toMatchObject({ ok: false, lost: true, error: { httpStatus: 408 } });
    }
    expect(fx.fake.orders.size).toBe(3);
    expect(fx.fake.requests.filter((r) => r.method === "POST")).toHaveLength(2);
  });
});

describe("cancel", () => {
  it("cancels by ids only (DELETE /order for one, /orders for several)", async () => {
    const pool = await inline();
    const c = submit(pool, [fx.intent(), fx.intent()]);
    const ids = (await c.result).outcomes.map((o) => (o.ok ? o.result.orderId! : ""));
    const cancel = (orderIds: string[]) =>
      new Promise<CancelOutcome>((r) => pool.cancel("acc-1", "bot-1", orderIds, r));

    const one = await cancel([ids[0]!]);
    expect(one.ok).toBe(true);
    expect(one.result!.canceled.map((x) => x.toLowerCase())).toEqual([ids[0]!.toLowerCase()]);
    expect(one.timings.tSentNs).toBeGreaterThan(one.timings.tSignedNs);
    expect(one.timings.tRespNs).toBeGreaterThan(one.timings.tSentNs);
    const both = await cancel(ids);
    expect(both.result!.canceled.map((x) => x.toLowerCase())).toEqual([ids[1]!.toLowerCase()]);
    expect(Object.keys(both.result!.notCanceled).map((x) => x.toLowerCase())).toEqual([ids[0]!.toLowerCase()]);

    const deletes = fx.fake.requests.filter((r) => r.method === "DELETE").map((r) => r.path);
    expect(deletes).toEqual(["/order", "/orders"]);
    expect(fx.fake.forbiddenCalls).toEqual([]);

    const bad = await cancel(["not-an-id"]);
    expect(bad).toMatchObject({ ok: false, result: null });
    expect(bad.error!.kind).toBe("validation");
  });
});

describe("prepare / submitPrepared", () => {
  const prepare = (pool: InlineExecutionPool, handle: string, intent: SubmitIntent) =>
    new Promise<SignedMsg>((resolve, reject) =>
      pool.prepare(handle, intent, { onPrepared: (_h, m) => resolve(m), onError: (_h, e) => reject(e) }),
    );

  it("sends the pre-signed order once, journaled at send time under the new clientOrderId", async () => {
    const pool = await inline();
    const intent = fx.intent();
    const msg = await prepare(pool, "h1", intent);
    expect(await journal()).toEqual([]);
    expect(pool.submitPrepared("h1", fx.intent({ priceMicros: 510_000n }), collect().cb)).toBe(false);
    const later = { ...fx.intent(), clientOrderId: "co-prepared", botId: "bot-9" };
    const c = collect();
    expect(pool.submitPrepared("h1", later, c.cb)).toBe(true);
    const { outcomes } = await c.result;
    expect(c.signed[0]).toEqual({ ...msg, clientOrderId: "co-prepared" });
    expect(outcomes[0]!.ok && outcomes[0]!.result.orderId?.toLowerCase()).toBe(msg.orderHash.toLowerCase());
    expect((await journal()).map((e) => [e.clientOrderId, e.botId, e.orderHash])).toEqual([
      ["co-prepared", "bot-9", msg.orderHash],
    ]);
    expect(pool.submitPrepared("h1", later, collect().cb)).toBe(false);
  });

  it("expires after the TTL; an unknown account fails the prepare", async () => {
    const pool = await inline({ prepareTtlMs: 30 });
    const intent = fx.intent();
    await prepare(pool, "h2", intent);
    await new Promise((r) => setTimeout(r, 60));
    expect(pool.submitPrepared("h2", intent, collect().cb)).toBe(false);
    await expect(prepare(pool, "h3", fx.intent({ accountId: "acc-x" }))).rejects.toThrow(/not loaded/);
    expect(posted()).toHaveLength(0);
  });
});

describe("originOf", () => {
  const LIVE = "https://clob.example";
  const PAPER = "http://127.0.0.1:4100";

  it("a live account always goes to the live origin", () => {
    expect(originOf({ venue: "live" }, LIVE)).toBe(LIVE);
    expect(originOf({}, LIVE)).toBe(LIVE);
    expect(originOf({ venue: "live", origin: `${LIVE}/` }, LIVE)).toBe(LIVE);
    expect(() => originOf({ venue: "live", origin: PAPER }, LIVE)).toThrow("must use the live CLOB origin");
  });

  it("a paper account goes only to a loopback origin other than the live one", () => {
    expect(originOf({ venue: "paper", origin: PAPER }, LIVE)).toBe(PAPER);
    expect(originOf({ venue: "paper", origin: "http://[::1]:4100" }, LIVE)).toBe("http://[::1]:4100");
    expect(() => originOf({ venue: "paper" }, LIVE)).toThrow("needs the paper venue origin");
    expect(() => originOf({ venue: "paper", origin: LIVE }, LIVE)).toThrow("must not use the live CLOB origin");
    expect(() => originOf({ venue: "paper", origin: "http://127.0.0.1.example:4100" }, LIVE)).toThrow("on loopback");
    expect(() => originOf({ venue: "paper", origin: "https://other.example" }, LIVE)).toThrow("on loopback");
  });
});

describe("secrets", () => {
  it("never reach the journal, the logs or inspect / JSON output", async () => {
    const pool = await inline();
    fx.fake.fail("POST /order", { destroy: true, accept: true });
    const intent = fx.intent();
    await submit(pool, [intent]).result;
    const r = collect();
    pool.resend("acc-1", "bot-1", intent.clientOrderId, r.cb);
    await r.result;
    await submit(pool, [fx.intent(), fx.intent()]).result;
    // A malformed key: the viem error would quote it.
    pool.setAccount({ ...fx.keys, accountId: "acc-bad", privateKey: `0x${"q".repeat(64)}` as Hex });
    const bad = [`0x${"q".repeat(64)}`, "q".repeat(64)];

    const outputs = [
      await journalText(),
      log.lines.join("\n"),
      inspect(pool, { depth: 20, showHidden: true }),
      JSON.stringify(pool),
    ];
    expect(outputs[0]!.length).toBeGreaterThan(0);
    expect(log.lines.some((l) => l.includes("Execution account rejected"))).toBe(true);
    for (const out of outputs) for (const s of [...fx.secrets, ...bad]) expect(out).not.toContain(s);
  });
});

describe("cachedLookup", () => {
  it("resolves once per TTL and serves the last answer when a re-resolve fails", async () => {
    let now = 0;
    let calls = 0;
    let fail = false;
    const resolve = ((
      _h: string,
      _o: unknown,
      cb: (err: Error | null, a: { address: string; family: number }[]) => void,
    ) => {
      calls++;
      if (fail) cb(new Error("ENOTFOUND"), []);
      else cb(null, [{ address: "127.0.0.1", family: 4 }]);
    }) as unknown as typeof dnsLookup;
    const lookup = cachedLookup(60_000, resolve, () => now);
    const ask = (all: boolean) =>
      new Promise<unknown>((r, j) =>
        lookup("clob.example", { all }, (err: unknown, a: unknown) => (err ? j(err) : r(a))),
      );
    expect(await ask(false)).toBe("127.0.0.1");
    expect(await ask(true)).toEqual([{ address: "127.0.0.1", family: 4 }]);
    expect(calls).toBe(1);
    now = 61_000;
    fail = true;
    expect(await ask(false)).toBe("127.0.0.1");
    expect(calls).toBe(2);
  });
});
