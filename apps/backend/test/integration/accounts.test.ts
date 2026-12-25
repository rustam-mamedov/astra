import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import type { Account, LiveAccount, Notification, Position, TestConnectionLine } from "@astra/shared";
import { eq, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import { pino } from "pino";
import { Registry } from "prom-client";
import { privateKeyToAddress } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { BusEvent } from "../../src/bus/envelope.js";
import { subscribeEvents } from "../../src/bus/events.js";
import { KEYS } from "../../src/bus/keys.js";
import { EnvKeyProvider, SecretBox } from "../../src/crypto/envelope.js";
import { rewrapAllSecrets } from "../../src/crypto/rewrap.js";
import * as s from "../../src/db/schema.js";
import { EngineKernel } from "../../src/engine/kernel.js";
import { TradingStack } from "../../src/engine/trading.js";
import { SimAccounts } from "../../src/venues/sim/accounts.js";
import { call, engineConfig, login, redisClient, startApi, type TestApi } from "./helpers.js";

const MASTER_KEY = randomBytes(32).toString("base64");
const hex = (n: number) => `0x${randomBytes(n).toString("hex")}`;

/** Every line the engine logs, to prove no secret reaches the log. */
const logLines: string[] = [];
const log = pino(
  { level: "trace" },
  new Writable({
    write(chunk: Buffer, _enc, cb) {
      logLines.push(chunk.toString("utf8"));
      cb();
    },
  }),
);

async function testConnection(api: TestApi, cookie: string, body: unknown): Promise<TestConnectionLine[]> {
  const r = await fetch(`${api.base}/api/v1/accounts/test-connection`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json", "x-astra-client": "web" },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (r.status !== 200)
    throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status, body: JSON.parse(text) as unknown });
  return text
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as TestConnectionLine);
}

const resultOf = (lines: TestConnectionLine[]) => {
  const r = lines.at(-1);
  if (r?.type !== "result") throw new Error("no result line");
  return r;
};

describe("accounts in sim mode", () => {
  let redis: Redis;
  let kernel: EngineKernel;
  let api: TestApi;
  let cookie: string;
  const privateKey = hex(32);
  const relayerApiKey = `rk-${randomBytes(12).toString("hex")}`;
  const wallet = hex(20);
  const input = { name: "Sim main", platform: "polymarket", walletAddress: wallet, privateKey, relayerApiKey } as const;
  let accountId = "";

  beforeAll(async () => {
    redis = redisClient();
    await redis.flushall();
    kernel = new EngineKernel(
      engineConfig({ ASTRA_MASTER_KEY: MASTER_KEY, ACCOUNT_SYNC_INTERVAL_MS: "1000" }),
      log,
      new Registry(),
      () => {},
    );
    await kernel.start();
    api = await startApi();
    cookie = await login(api);
  });
  afterAll(async () => {
    // Other files read an empty database.
    await kernel?.shutdown();
    if (api) {
      await api.ctx.db.delete(s.notifications);
      await api.ctx.db.delete(s.accountReconciliations);
      await api.ctx.db.delete(s.accounts);
    }
    await api?.close();
    await kernel?.shutdown();
    await redis?.quit();
  });

  it("streams the five connection steps and returns a verification", async () => {
    const lines = await testConnection(api, cookie, { input });
    const steps = lines.filter((l) => l.type === "progress").map((l) => `${l.step}:${l.state}`);
    expect(steps).toEqual([
      "signer:running",
      "signer:ok",
      "wallet:running",
      "wallet:ok",
      "clob:running",
      "clob:ok",
      "relayer:running",
      "relayer:ok",
      "approvals:running",
      "approvals:ok",
    ]);
    const r = resultOf(lines);
    expect(r).toMatchObject({
      ok: true,
      walletType: "DEPOSIT_WALLET",
      cash: "1000",
      positionsValue: "0",
      approvalsOk: true,
    });
    expect(r.signerAddress?.toLowerCase()).toBe(privateKeyToAddress(privateKey as `0x${string}`).toLowerCase());
  });

  it("reports a failing step", async () => {
    const r = resultOf(await testConnection(api, cookie, { input: { ...input, privateKey: "bad-key" } }));
    expect(r).toMatchObject({ ok: false, failedStep: "signer", error: "Invalid private key" });
  });

  it("creates the account with an encrypted secret and consumes the verification", async () => {
    const r = resultOf(await testConnection(api, cookie, { input }));
    // A different key than the tested one is refused.
    expect(
      await call(api, "POST", "/api/v1/accounts", {
        cookie,
        body: { input: { ...input, relayerApiKey: "rk-other" }, verificationId: r.verificationId },
      }),
    ).toMatchObject({
      status: 409,
      body: { error: { code: "VERIFICATION_EXPIRED" } },
    });
    const r2 = resultOf(await testConnection(api, cookie, { input }));
    const created = await call(api, "POST", "/api/v1/accounts", {
      cookie,
      body: { input, verificationId: r2.verificationId },
    });
    expect(created.status).toBe(200);
    const a = created.body as LiveAccount;
    accountId = a.id;
    expect(a).toMatchObject({ name: "Sim main", status: "connected", realCash: "1000", approvalsOk: true });
    expect(a.walletAddress.toLowerCase()).toBe(wallet.toLowerCase());
    expect(a.credentialsMasked).toEqual({
      privateKey: `••••${privateKey.slice(-4)}`,
      relayerApiKey: `••••${relayerApiKey.slice(-4)}`,
    });
    // The wallet is taken now; the verification is spent either way.
    expect(
      await call(api, "POST", "/api/v1/accounts", {
        cookie,
        body: { input: { ...input, name: "Other" }, verificationId: r2.verificationId },
      }),
    ).toMatchObject({
      status: 400,
      body: { error: { code: "VALIDATION", message: "This wallet is already connected as “Sim main”" } },
    });
    expect(await redis.exists(KEYS.verification(r2.verificationId ?? ""))).toBe(0);

    const [row] = await api.ctx.db.select().from(s.accounts).where(eq(s.accounts.id, a.id));
    const stored = Buffer.from(row?.secrets ?? []).toString("utf8");
    expect(stored).toContain('"wrappedDek"');
    for (const secret of [privateKey, privateKey.slice(2), relayerApiKey, MASTER_KEY])
      expect(stored).not.toContain(secret);
  });

  it("rejects a second account on the same wallet and a taken name", async () => {
    const r = resultOf(await testConnection(api, cookie, { input: { ...input, name: "Twin" } }));
    expect(r).toMatchObject({
      ok: false,
      failedStep: "wallet",
      error: "This wallet is already connected as “Sim main”",
    });
    expect(
      await call(api, "POST", "/api/v1/accounts", {
        cookie,
        body: {
          input: { ...input, walletAddress: hex(20), name: "sim MAIN" },
          verificationId: "01a0da6e-0000-7000-8000-00000000000f",
        },
      }),
    ).toMatchObject({
      status: 409,
      body: { error: { code: "NAME_TAKEN" } },
    });
  });

  it("renames, syncs and publishes account events", async () => {
    const seen: BusEvent[] = [];
    const sub = redisClient();
    const stop = await subscribeEvents(sub, (e) => seen.push(e));
    try {
      const renamed = await call(api, "PATCH", `/api/v1/accounts/${accountId}`, {
        cookie,
        body: { name: "Sim renamed" },
      });
      expect(renamed).toMatchObject({ status: 200, body: { name: "Sim renamed" } });
      await vi.waitFor(() =>
        expect(
          seen.some(
            (e) =>
              e.channel === `account:${accountId}` &&
              (e.event as { account?: Account }).account?.name === "Sim renamed",
          ),
        ).toBe(true),
      );
      const synced = await call(api, "POST", `/api/v1/accounts/${accountId}/sync`, { cookie });
      expect(synced).toMatchObject({ status: 200, body: { status: "connected", realCash: "1000" } });
      expect(await call(api, "GET", `/api/v1/accounts/${accountId}/unattributed-positions`, { cookie })).toMatchObject({
        status: 200,
        body: [] as Position[],
      });
    } finally {
      await stop();
      await sub.quit();
    }
  });

  it("updates credentials of the same wallet and refuses another wallet", async () => {
    const nextKey = `rk-${randomBytes(12).toString("hex")}`;
    const next = { ...input, name: "Sim renamed", relayerApiKey: nextKey };
    const other = resultOf(
      await testConnection(api, cookie, { input: { ...next, walletAddress: hex(20) }, accountId }),
    );
    expect(other).toMatchObject({
      ok: false,
      failedStep: "wallet",
      error: "The wallet address of an existing account can't be changed — add a new account instead",
    });
    const r = resultOf(await testConnection(api, cookie, { input: next, accountId }));
    expect(r.ok).toBe(true);
    const put = await call(api, "PUT", `/api/v1/accounts/${accountId}/credentials`, {
      cookie,
      body: { input: next, verificationId: r.verificationId },
    });
    expect(put).toMatchObject({
      status: 200,
      body: { credentialsMasked: { relayerApiKey: `••••${nextKey.slice(-4)}` } },
    });
  });

  it("on a restart the live heartbeat chain starts before the trading state loads; the core gets the account after", async () => {
    const seen: string[] = [];
    const heartbeat = SimAccounts.prototype.heartbeat;
    const hb = vi.spyOn(SimAccounts.prototype, "heartbeat").mockImplementation(function (this: SimAccounts) {
      seen.push("heartbeat");
      return heartbeat.call(this);
    });
    const stack = TradingStack.prototype as unknown as { load(): Promise<void> };
    const load = stack.load;
    const ld = vi.spyOn(stack, "load").mockImplementation(async function (this: TradingStack) {
      seen.push("load");
      await load.call(this);
      seen.push("loaded");
    });
    const opened = TradingStack.prototype.opened;
    const op = vi.spyOn(TradingStack.prototype, "opened").mockImplementation(function (this: TradingStack, ...a) {
      if (a[0] === accountId) seen.push("opened");
      return opened.apply(this, a);
    });
    try {
      await kernel.shutdown();
      seen.length = 0;
      kernel = new EngineKernel(
        engineConfig({ ASTRA_MASTER_KEY: MASTER_KEY, ACCOUNT_SYNC_INTERVAL_MS: "1000" }),
        log,
        new Registry(),
        () => {},
      );
      await kernel.start();
    } finally {
      hb.mockRestore();
      ld.mockRestore();
      op.mockRestore();
    }
    expect(seen.indexOf("heartbeat")).toBeGreaterThan(-1);
    expect(seen.indexOf("heartbeat")).toBeLessThan(seen.indexOf("loaded"));
    // Handed to the trading core once, after the load.
    expect(seen.filter((x) => x === "opened")).toHaveLength(1);
    expect(seen.indexOf("opened")).toBeGreaterThan(seen.indexOf("loaded"));
    await vi.waitFor(
      async () =>
        expect(await call(api, "GET", `/api/v1/accounts/${accountId}`, { cookie })).toMatchObject({
          body: { status: "connected" },
        }),
      {
        timeout: 5_000,
      },
    );
  });

  it("turns balance_mismatch when bots hold more cash than the wallet, and refuses delete while bots exist", async () => {
    const botId = "01a0da6e-619a-7537-abe2-54e081f95c77";
    // Bots belong to the engine: a row written behind its back is picked up by the next start.
    const restart = async () => {
      await kernel.shutdown();
      kernel = new EngineKernel(
        engineConfig({ ASTRA_MASTER_KEY: MASTER_KEY, ACCOUNT_SYNC_INTERVAL_MS: "1000" }),
        log,
        new Registry(),
        () => {},
      );
      await kernel.start();
    };
    await api.ctx.db.insert(s.bots).values({
      id: botId,
      name: "Allocator",
      accountId,
      strategyId: "test",
      strategyVersion: "1.0.0",
      params: {},
      risk: { maxOrderUsd: "10", maxOpenPositions: 5, maxExposurePerMarket: { type: "usd", value: "100" } },
      cashMicros: 1_500_000_000n,
    });
    try {
      await restart();
      await vi.waitFor(
        async () =>
          expect(await call(api, "GET", `/api/v1/accounts/${accountId}`, { cookie })).toMatchObject({
            body: {
              status: "balance_mismatch",
              statusMessage: "Real cash is $500.00 below the cash allocated to bots",
              unallocated: "-500",
            },
          }),
        { timeout: 5_000 },
      );
      const n = await call(api, "GET", "/api/v1/notifications", { cookie });
      expect(
        (n.body as Notification[]).some((x) => x.link === `/accounts/${accountId}` && x.severity === "warning"),
      ).toBe(true);
      expect(await call(api, "DELETE", `/api/v1/accounts/${accountId}`, { cookie })).toMatchObject({
        status: 409,
        body: { error: { code: "ACCOUNT_IN_USE", message: "Archive all bots of this account before deleting it" } },
      });
    } finally {
      await api.ctx.db.execute(sql`delete from bot_logs where bot_id = ${botId}::uuid`);
      await api.ctx.db.execute(sql`delete from equity_points where bot_id = ${botId}::uuid`);
      await api.ctx.db.delete(s.bots).where(eq(s.bots.id, botId));
      await restart();
    }
    await vi.waitFor(
      async () =>
        expect(await call(api, "GET", `/api/v1/accounts/${accountId}`, { cookie })).toMatchObject({
          body: { status: "connected" },
        }),
      {
        timeout: 5_000,
      },
    );
  }, 30_000);

  it("sets up missing approvals; the status change needs no notification", async () => {
    const w2 = hex(20);
    const input2 = { ...input, name: "No approvals", walletAddress: w2, privateKey: "noapprove-1" };
    const r = resultOf(await testConnection(api, cookie, { input: input2 }));
    expect(r).toMatchObject({ ok: true, approvalsOk: false });
    const created = await call(api, "POST", "/api/v1/accounts", {
      cookie,
      body: { input: input2, verificationId: r.verificationId },
    });
    expect(created).toMatchObject({
      status: 200,
      body: { status: "approvals_required", statusMessage: "Trading approvals are not set up for this wallet" },
    });
    const id2 = (created.body as Account).id;
    const done = await call(api, "POST", `/api/v1/accounts/${id2}/approvals`, { cookie });
    expect(done).toMatchObject({ status: 200, body: { status: "connected", approvalsOk: true } });
    // Deletion is soft: secrets are wiped, the account disappears from the list.
    expect((await call(api, "DELETE", `/api/v1/accounts/${id2}`, { cookie })).status).toBe(204);
    const [row] = await api.ctx.db.select().from(s.accounts).where(eq(s.accounts.id, id2));
    expect(row?.secrets).toBeNull();
    expect(row?.deletedAt).toBeInstanceOf(Date);
    expect(await call(api, "GET", `/api/v1/accounts/${id2}`, { cookie })).toMatchObject({ status: 404 });
    expect(await redis.exists(KEYS.unattributed(id2))).toBe(0);
  }, 20_000);

  it("turns error when the stored secrets can't be decrypted, and notifies once", async () => {
    await kernel.shutdown();
    // Restart with another master key: the account can't be opened.
    kernel = new EngineKernel(
      engineConfig({ ASTRA_MASTER_KEY: randomBytes(32).toString("base64"), ACCOUNT_SYNC_INTERVAL_MS: "1000" }),
      log,
      new Registry(),
      () => {},
    );
    await kernel.start();
    await vi.waitFor(
      async () =>
        expect(await call(api, "GET", `/api/v1/accounts/${accountId}`, { cookie })).toMatchObject({
          body: { status: "error", statusMessage: "Stored credentials can't be decrypted — check ASTRA_MASTER_KEY" },
        }),
      { timeout: 10_000 },
    );
    // The notification is written right after the status; later syncs (1 s) don't repeat it.
    const errors = async () =>
      ((await call(api, "GET", "/api/v1/notifications", { cookie })).body as Notification[]).filter(
        (x) => x.link === `/accounts/${accountId}` && x.severity === "error",
      );
    await vi.waitFor(async () => expect(await errors()).toHaveLength(1), { timeout: 5_000 });
    await new Promise((r) => setTimeout(r, 2_500));
    expect(await errors()).toHaveLength(1);
    expect(await call(api, "POST", `/api/v1/accounts/${accountId}/sync`, { cookie })).toMatchObject({
      status: 409,
      body: { error: { code: "ACCOUNT_NOT_TRADABLE" } },
    });
    expect(await call(api, "POST", `/api/v1/accounts/${accountId}/approvals`, { cookie })).toMatchObject({
      status: 409,
      body: { error: { code: "ACCOUNT_NOT_TRADABLE", message: "Update the account credentials first" } },
    });
  }, 20_000);

  it("rotates the master key and reconnects the account (the engine is stopped meanwhile)", async () => {
    await kernel.shutdown();
    const next = randomBytes(32).toString("base64");
    const box = new SecretBox(new EnvKeyProvider(next, [MASTER_KEY]));
    expect(await rewrapAllSecrets(api.ctx.db, box)).toMatchObject({ rewrapped: 1, failed: [] });
    expect(await rewrapAllSecrets(api.ctx.db, box)).toMatchObject({ rewrapped: 0, current: 1 });
    // The new key alone opens it now.
    kernel = new EngineKernel(
      engineConfig({ ASTRA_MASTER_KEY: next, ACCOUNT_SYNC_INTERVAL_MS: "1000" }),
      log,
      new Registry(),
      () => {},
    );
    await kernel.start();
    await vi.waitFor(
      async () =>
        expect(await call(api, "GET", `/api/v1/accounts/${accountId}`, { cookie })).toMatchObject({
          body: { status: "connected" },
        }),
      {
        timeout: 10_000,
      },
    );
    // The notification can land after the status flips.
    await vi.waitFor(
      async () => {
        const n = (await call(api, "GET", "/api/v1/notifications", { cookie })).body as Notification[];
        expect(
          n.some(
            (x) =>
              x.link === `/accounts/${accountId}` && x.severity === "info" && x.title === "Sim renamed reconnected",
          ),
        ).toBe(true);
      },
      { timeout: 5_000 },
    );
    const logged = logLines.join("\n");
    expect(logged).not.toContain(next);
  }, 20_000);

  it("never logs a secret", () => {
    const all = logLines.join("\n");
    expect(all.length).toBeGreaterThan(0);
    for (const secret of [privateKey, privateKey.slice(2), relayerApiKey, MASTER_KEY])
      expect(all).not.toContain(secret);
  });
});
