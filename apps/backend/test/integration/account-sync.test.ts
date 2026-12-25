import { randomBytes } from "node:crypto";
import type { Account, TestConnectionLine } from "@astra/shared";
import { eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { Registry } from "prom-client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as s from "../../src/db/schema.js";
import { EngineKernel } from "../../src/engine/kernel.js";
import type { AccountHandle } from "../../src/venues/types.js";
import { SimAccounts } from "../../src/venues/sim/accounts.js";
import { call, engineConfig, login, redisClient, silentLog, startApi, type TestApi } from "./helpers.js";

const hex = (n: number) => `0x${randomBytes(n).toString("hex")}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function connect(api: TestApi, cookie: string, name: string, wallet: string): Promise<Account> {
  const input = {
    name,
    platform: "polymarket",
    walletAddress: wallet,
    privateKey: hex(32),
    relayerApiKey: `rk-${randomBytes(8).toString("hex")}`,
  };
  const r = await fetch(`${api.base}/api/v1/accounts/test-connection`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json", "x-astra-client": "web" },
    body: JSON.stringify({ input }),
  });
  const last = (await r.text())
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as TestConnectionLine)
    .at(-1);
  if (last?.type !== "result" || !last.ok) throw new Error("test connection failed");
  const created = await call(api, "POST", "/api/v1/accounts", {
    cookie,
    body: { input, verificationId: last.verificationId },
  });
  expect(created.status).toBe(200);
  return created.body as Account;
}

/** The periodic sync is gated per account, so one stuck account never stalls the others. */
describe("periodic account sync", () => {
  let redis: Redis;
  let kernel: EngineKernel;
  let api: TestApi;
  let cookie: string;
  const slowWallet = hex(20);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let slowCalls = 0;

  beforeAll(async () => {
    const balances = SimAccounts.prototype.balances;
    vi.spyOn(SimAccounts.prototype, "balances").mockImplementation(async function (
      this: SimAccounts,
      h: AccountHandle,
    ) {
      if (h.walletAddress.toLowerCase() === slowWallet.toLowerCase()) {
        slowCalls++;
        await gate;
      }
      return balances.call(this, h);
    });
    redis = redisClient();
    await redis.flushall();
    kernel = new EngineKernel(
      engineConfig({ ASTRA_MASTER_KEY: randomBytes(32).toString("base64"), ACCOUNT_SYNC_INTERVAL_MS: "1000" }),
      silentLog,
      new Registry(),
      () => {},
    );
    await kernel.start();
    api = await startApi();
    cookie = await login(api);
  });
  afterAll(async () => {
    release();
    await kernel?.shutdown();
    if (api) {
      await api.ctx.db.delete(s.accountReconciliations);
      await api.ctx.db.delete(s.notifications);
      await api.ctx.db.delete(s.accounts);
    }
    await api?.close();
    await redis?.quit();
    vi.restoreAllMocks();
  });

  it("keeps syncing healthy accounts while another one hangs, without piling up syncs of the stuck one", async () => {
    await connect(api, cookie, "Slow", slowWallet);
    const fast = await connect(api, cookie, "Fast", hex(20));
    const syncedAt = async () => {
      const [row] = await api.ctx.db
        .select({ t: s.accounts.lastSyncedAt })
        .from(s.accounts)
        .where(eq(s.accounts.id, fast.id));
      return row?.t?.getTime() ?? 0;
    };
    await vi.waitUntil(() => slowCalls > 0, { timeout: 5_000 });
    const t0 = await syncedAt();
    await sleep(2_200);
    const t1 = await syncedAt();
    await sleep(2_200);
    expect(t1).toBeGreaterThan(t0);
    expect(await syncedAt()).toBeGreaterThan(t1);
    // Ticks skip the account whose sync is still in flight.
    expect(slowCalls).toBe(1);
    release();
    await vi.waitUntil(() => slowCalls > 1, { timeout: 5_000 });
  });
});
