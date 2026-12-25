import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, gte, inArray, or } from "drizzle-orm";
import type { Redis } from "ioredis";
import { Registry } from "prom-client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { defaultParams, type Account, type Bot, type PaperLedgerEntry } from "@astra/shared";
import { newId } from "../../src/common/ids.js";
import * as p from "../../src/db/schema-partitioned.js";
import * as s from "../../src/db/schema.js";
import { loadAccounts } from "../../src/db/account-view.js";
import { loadRedemptions, loadTradingState, replayJournal } from "../../src/engine/bots/loader.js";
import {
  JOURNAL_VERSION,
  JournalWriter,
  paperJournalRoot,
  workerDir,
  type JournalEntry,
} from "../../src/engine/execution/journal.js";
import { KEYS } from "../../src/bus/keys.js";
import { EngineKernel } from "../../src/engine/kernel.js";
import { resetFailedRedeems } from "../../src/engine/maintenance.js";
import { manifest as MM } from "../../src/strategies/spread-market-maker/1.0.0/index.js";
import { call, engineConfig, login, redisClient, silentLog, startApi, type TestApi } from "./helpers.js";

/**
 * A database holding paper rows (a `paper` account with its wallet and ledger, `paper` bots with open orders,
 * open and resolved positions and a submitted redemption) next to live ones.
 * - Engine with the paper venue off (`PAPER_ENABLED=false`): it loads the paper rows, but a paper account
 *   never opens (it never falls back to the live venue), so nothing of it is synced, redeemed or reconciled; live
 *   behaviour is unchanged. `paper-flow.test.ts` trades on the paper venue.
 * - Api: paper rows are visible by id and in the lists; the aggregates cover one `scope` (`live` by
 *   default), so the live numbers never include paper rows.
 */

const hex = (n: number) => `0x${randomBytes(n).toString("hex")}`;
const STARTED = new Date(Date.now() - 1_000); // cleanup: the engine and the kill switch write their own notifications
const LA = newId(); // live account (undecryptable secrets: opened with an error, which is fine here)
const LB = newId(); // live bot
const PA = newId(); // paper account
const PB = newId(); // paper bot, running
const PB2 = newId(); // paper bot, paused
const PAPER_BOTS = [PB, PB2];
const BOTS = [LB, ...PAPER_BOTS];
const P_ORDER = newId();
const P_OPEN = newId();
const P_RESOLVED = newId();
const P_FAILED = newId();
const P_REDEMPTION = newId();
const PAPER_WALLET = hex(20);
const ACCOUNT_NAME = `Paper acct ${PA.slice(-12)}`;
const BOT_NAME = `Paper bot ${PB.slice(-12)}`;
const LEDGER = [0, 1, 2, 3, 4].map(() => newId()); // paper ledger rows, oldest first

let redis: Redis;
let api: TestApi;
let kernel: EngineKernel;
let cookie: string;

async function seed(db: TestApi["ctx"]["db"]) {
  const now = new Date();
  await db.insert(s.accounts).values([
    {
      id: LA,
      name: `Live acct ${LA.slice(-12)}`,
      walletAddress: hex(20),
      walletType: "EOA",
      signerAddress: hex(20),
      secretsMask: { privateKey: "••••0000", relayerApiKey: "••••0000" },
    },
    {
      id: PA,
      name: ACCOUNT_NAME,
      kind: "paper",
      walletAddress: PAPER_WALLET,
      walletType: "EOA",
      signerAddress: hex(20),
      secretsMask: { privateKey: "paper", relayerApiKey: "paper" },
      status: "connected",
      realCashMicros: 100_000_000n,
      lastSyncedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    },
  ]);
  await db.insert(s.paperWallets).values({
    address: PAPER_WALLET,
    accountId: PA,
    cashMicros: 100_000_000n,
    depositedMicros: 105_000_000n,
    withdrawnMicros: 5_000_000n,
  });
  const ledger: [string, bigint][] = [
    ["init", 100_000_000n],
    ["deposit", 3_000_000n],
    ["withdraw", -5_000_000n],
    ["deposit", 2_000_000n],
    ["redeem", 0n],
  ];
  await db.insert(s.paperLedger).values(
    ledger.map(([kind, amountMicros], i) => ({
      id: LEDGER[i]!,
      address: PAPER_WALLET,
      kind,
      amountMicros,
      opId: `op-${LEDGER[i]}`,
      ts: new Date(now.getTime() - (10 - i) * 60_000),
    })),
  );
  const bot = (id: string, name: string, accountId: string, mode: string, status: string) => ({
    id,
    name,
    accountId,
    mode,
    status,
    strategyId: "spread-market-maker",
    strategyVersion: "1.0.0",
    params: defaultParams(MM.params),
    risk: {
      stopLoss: { type: "percent", value: "20", action: "pause" },
      maxOrderUsd: "25",
      maxOpenPositions: 3,
      maxExposurePerMarket: { type: "usd", value: "50" },
    },
    cashMicros: 10_000_000n,
    capitalMicros: 10_000_000n,
  });
  await db
    .insert(s.bots)
    .values([
      bot(LB, `Live bot ${LB.slice(-12)}`, LA, "live", "paused"),
      bot(PB, BOT_NAME, PA, "paper", "running"),
      bot(PB2, `Paper bot ${PB2.slice(-12)}`, PA, "paper", "paused"),
    ] as (typeof s.bots.$inferInsert)[]);
  // "Promote to live": the live bot was cloned from the running paper bot.
  await db.update(s.bots).set({ promotedFrom: PB }).where(eq(s.bots.id, LB));
  await db.insert(s.orders).values({
    id: P_ORDER,
    clientSeq: 1n,
    botId: PB,
    accountId: PA,
    marketId: "paper-m1",
    tokenId: "paper-t1",
    outcome: "Yes",
    side: "BUY",
    type: "LIMIT",
    timeInForce: "GTC",
    priceMicros: 500_000n,
    sizeMicros: 2_000_000n,
    status: "open",
    exchangeOrderId: hex(32),
  } as typeof s.orders.$inferInsert);
  const pos = (id: string, status: string, redeemStatus: string) => ({
    id,
    botId: PB,
    accountId: PA,
    marketId: `paper-${id}`,
    tokenId: `paper-t-${id}`,
    outcome: "Yes",
    sharesMicros: 5_000_000n,
    status,
    redeemStatus,
    ...(status === "resolved" ? { payoutMicros: 5_000_000n } : {}),
  });
  await db
    .insert(s.positions)
    .values([
      pos(P_OPEN, "open", "none"),
      pos(P_RESOLVED, "resolved", "pending"),
      pos(P_FAILED, "resolved", "failed"),
    ] as (typeof s.positions.$inferInsert)[]);
  await db
    .insert(s.redemptions)
    .values({ id: P_REDEMPTION, accountId: PA, conditionIds: [hex(32)], relayerTxId: "paper-tx", state: "submitted" });
  await db.insert(p.activity).values([
    { id: newId(), ts: now, botId: PB, kind: "trade", message: "paper fill" },
    { id: newId(), ts: now, botId: LB, kind: "system", message: "live" },
  ]);
  await db.insert(p.botLogs).values([
    { id: newId(), botId: PB, ts: now, level: "INFO", category: "SYSTEM", message: "Bot started", event: "started" },
    { id: newId(), botId: LB, ts: now, level: "INFO", category: "SYSTEM", message: "Bot paused", event: "paused" },
  ]);
  await db.insert(p.equityPoints).values([
    {
      botId: PB,
      ts: new Date(now.getTime() - 60_000),
      equityMicros: 12_000_000n,
      capitalMicros: 10_000_000n,
      resolution: "5s",
    },
    {
      botId: LB,
      ts: new Date(now.getTime() - 60_000),
      equityMicros: 10_000_000n,
      capitalMicros: 10_000_000n,
      resolution: "5s",
    },
  ] as (typeof p.equityPoints.$inferInsert)[]);
  const day = now.toISOString().slice(0, 10);
  await db.insert(s.notifications).values([
    {
      id: newId(),
      severity: "info",
      title: "paper bot",
      message: "m",
      link: `/bots/${PB}`,
      dedupeKey: `pb-${PB}`,
      dayLocal: day,
    },
    {
      id: newId(),
      severity: "info",
      title: "paper acct",
      message: "m",
      link: `/accounts/${PA}`,
      dedupeKey: `pa-${PA}`,
      dayLocal: day,
    },
    {
      id: newId(),
      severity: "info",
      title: "live bot",
      message: "m",
      link: `/bots/${LB}`,
      dedupeKey: `lb-${LB}`,
      dayLocal: day,
    },
  ]);
}

async function cleanup(db: TestApi["ctx"]["db"]) {
  await db.delete(s.notifications).where(gte(s.notifications.ts, STARTED));
  await db.delete(p.equityPoints).where(inArray(p.equityPoints.botId, BOTS));
  await db.delete(p.botLogs).where(inArray(p.botLogs.botId, BOTS));
  await db.delete(p.activity).where(inArray(p.activity.botId, BOTS));
  await db.delete(s.redemptions).where(eq(s.redemptions.accountId, PA));
  await db.delete(s.positions).where(inArray(s.positions.botId, BOTS));
  await db.delete(s.orders).where(inArray(s.orders.botId, BOTS));
  await db.delete(s.budgetLedger).where(inArray(s.budgetLedger.botId, BOTS));
  await db.delete(s.botConfigVersions).where(inArray(s.botConfigVersions.botId, BOTS));
  await db.update(s.bots).set({ promotedFrom: null }).where(inArray(s.bots.id, BOTS));
  await db.delete(s.bots).where(inArray(s.bots.id, BOTS));
  await db.delete(s.paperLedger).where(eq(s.paperLedger.address, PAPER_WALLET));
  await db.delete(s.paperWallets).where(eq(s.paperWallets.address, PAPER_WALLET));
  await db.delete(s.accounts).where(or(eq(s.accounts.id, LA), eq(s.accounts.id, PA)));
}

beforeAll(async () => {
  redis = redisClient();
  await redis.flushall();
  api = await startApi();
  await seed(api.ctx.db);
  kernel = new EngineKernel(engineConfig(), silentLog, new Registry(), vi.fn());
  await kernel.start();
  cookie = await login(api);
}, 60_000);

afterAll(async () => {
  await kernel?.shutdown();
  if (api) {
    await cleanup(api.ctx.db);
    await api.close();
  }
  await redis?.quit();
});

const get = async (path: string) => call(api, "GET", `/api/v1${path}`, { cookie });

describe("engine loaders load paper rows", () => {
  it("loadTradingState, loadRedemptions and loadAccounts return both kinds", async () => {
    const db = api.ctx.db;
    const state = await loadTradingState(db);
    const byId = new Map(state.bots.map((b) => [b.id, b]));
    expect([LB, PB, PB2].map((id) => byId.get(id)?.mode)).toEqual(["live", "paper", "paper"]);
    expect(byId.get(LB)?.promotedFrom).toEqual({ id: PB, name: BOT_NAME });
    expect(state.orders.map((o) => o.id)).toContain(P_ORDER);
    expect([...byId.get(PB)!.positions.values()].map((x) => x.id)).toEqual([P_OPEN]);
    const redeem = await loadRedemptions(db);
    expect(redeem.positions.map((x) => x.id)).toEqual(expect.arrayContaining([P_RESOLVED, P_FAILED]));
    const accounts = (await loadAccounts(db)).map((a) => a.id);
    expect(accounts).toEqual(expect.arrayContaining([LA, PA]));
    const [paper] = await loadAccounts(db, [PA]);
    expect(paper).toMatchObject({ id: PA, kind: "paper", realCash: "100", deposited: "105", withdrawn: "5" });
  });

  it("the journal replay covers the entries of both kinds", async () => {
    const root = mkdtempSync(join(tmpdir(), "astra-paper-journal-"));
    try {
      const entry = (accountId: string): JournalEntry => ({
        v: JOURNAL_VERSION,
        clientOrderId: newId(),
        botId: accountId === PA ? PB : LB,
        accountId,
        orderHash: hex(32) as JournalEntry["orderHash"],
        intentTs: 1,
        signedTs: 1,
        body: { order: { salt: 1 } },
      });
      const paper = entry(PA);
      const live = entry(LA);
      // The paper worker journals under `<root>/paper/worker-<n>`, the live one under `<root>/worker-<n>`.
      const lw = new JournalWriter({ dir: workerDir(root, 0) });
      const pw = new JournalWriter({ dir: workerDir(paperJournalRoot(root), 0) });
      lw.append([live]);
      pw.append([paper]);
      lw.close();
      pw.close();
      const orphans = await replayJournal(api.ctx.db, root, []);
      expect([...orphans.values()].map((e) => e.clientOrderId).sort()).toEqual(
        [paper.clientOrderId, live.clientOrderId].sort(),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retry-redeem covers paper positions too (a paper redeem goes through the paper venue)", async () => {
    expect((await resetFailedRedeems(api.ctx.db, { apply: false, accountId: PA })).ids).toEqual([P_FAILED]);
  });
});

describe("paper venue off: paper rows stay untouched, live behaviour is unchanged", () => {
  it("publishes paperEnabled=false", async () => {
    expect(JSON.parse((await redis.get(KEYS.enginePaper)) ?? "null")).toEqual({ paperEnabled: false });
  });

  it("a paper account stays closed (never on the live venue): no redeem attempt, no sync, no order reconciliation", async () => {
    await new Promise((r) => setTimeout(r, 1_500));
    const db = api.ctx.db;
    const [acct] = await db.select().from(s.accounts).where(eq(s.accounts.id, PA));
    expect(acct).toMatchObject({ status: "error", statusMessage: "Paper trading is unavailable" });
    expect(acct?.lastSyncedAt.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    // The seeded batch has no submitted position: closed at restart like a live one, without a redeem attempt.
    const [red] = await db.select().from(s.redemptions).where(eq(s.redemptions.id, P_REDEMPTION));
    expect(red).toMatchObject({ state: "failed", attempts: 0, error: "No submitted positions at restart" });
    const pos = await db
      .select({ id: s.positions.id, r: s.positions.redeemStatus })
      .from(s.positions)
      .where(eq(s.positions.botId, PB));
    expect(Object.fromEntries(pos.map((x) => [x.id, x.r]))).toEqual({
      [P_OPEN]: "none",
      [P_RESOLVED]: "pending",
      [P_FAILED]: "failed",
    });
    const [ord] = await db.select().from(s.orders).where(eq(s.orders.id, P_ORDER));
    expect(ord?.status).toBe("open");
    // The running paper bot cannot resume on an account that is not tradable; the live bot keeps its status.
    const bots = await db.select({ id: s.bots.id, status: s.bots.status }).from(s.bots).where(inArray(s.bots.id, BOTS));
    expect(Object.fromEntries(bots.map((x) => [x.id, x.status]))).toEqual({
      [LB]: "paused",
      [PB]: "error",
      [PB2]: "paused",
    });
  });

  it("commands reach paper accounts; the venue-bound ones say the paper venue is unavailable", async () => {
    await expect(api.ctx.commands.send("account.sync", { accountId: PA })).rejects.toMatchObject({
      code: "ACCOUNT_NOT_TRADABLE",
      message: "Sync failed: Paper trading is unavailable",
    });
    await expect(api.ctx.commands.send("account.rename", { accountId: PA, name: ACCOUNT_NAME })).resolves.toMatchObject(
      { accountId: PA },
    );
  });

  it("the kill switch counts paper bots like live ones (none can close positions here: no account is tradable)", async () => {
    const r = await call(api, "POST", "/api/v1/system/kill-switch", { cookie, body: { closePositions: true } });
    try {
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ paused: 0, stopped: 0, skipped: 3 });
      const rows = await api.ctx.db
        .select({ id: s.bots.id, status: s.bots.status })
        .from(s.bots)
        .where(inArray(s.bots.id, PAPER_BOTS));
      expect(Object.fromEntries(rows.map((x) => [x.id, x.status]))).toEqual({ [PB]: "error", [PB2]: "paused" });
    } finally {
      expect((await call(api, "DELETE", "/api/v1/system/kill-switch", { cookie })).status).toBe(204);
    }
  });
});

describe("api shows paper rows by id and splits the aggregates by scope", () => {
  it("lists and gets both kinds; a paper account has no wallet fields", async () => {
    const accounts = (await get("/accounts")).body as Account[];
    expect(accounts.map((a) => a.id)).toEqual(expect.arrayContaining([LA, PA]));
    const r = await get(`/accounts/${PA}`);
    expect(r.status).toBe(200);
    // unallocated = virtual cash 100 − Σ bot.cash of its non-archived bots (2 × 10).
    expect(r.body).toMatchObject({
      id: PA,
      kind: "paper",
      realCash: "100",
      deposited: "105",
      withdrawn: "5",
      unallocated: "80",
    });
    for (const field of ["walletAddress", "signerAddress", "credentialsMasked", "approvalsOk"])
      expect(r.body).not.toHaveProperty(field);
    const live = (await get(`/accounts/${LA}`)).body as Account;
    expect(live).toMatchObject({ kind: "live", walletAddress: expect.any(String) });
    expect(Number(live.unallocated)).toBe(Number(live.realCashEffective) - 10);
    const bots = (await get("/bots?includeArchived=true")).body as Bot[];
    expect(Object.fromEntries(bots.filter((b) => BOTS.includes(b.id)).map((b) => [b.id, b.mode]))).toEqual({
      [LB]: "live",
      [PB]: "paper",
      [PB2]: "paper",
    });
    expect((await get(`/bots/${PB}`)).body).toMatchObject({ id: PB, mode: "paper", accountId: PA });
    for (const path of [
      `/bots/${PB}/orders?scope=open`,
      `/bots/${PB}/positions`,
      `/bots/${PB}/trades`,
      `/bots/${PB}/logs`,
      `/bots/${PB}/ledger`,
      `/bots/${PB}/equity?period=24h`,
    ]) {
      expect((await get(path)).status, path).toBe(200);
    }
    expect((await get(`/accounts/${PA}/unattributed-positions`)).body).toEqual([]);
  });

  it("a bot promoted from a paper bot names its source", async () => {
    expect((await get(`/bots/${LB}`)).body).toMatchObject({ promotedFrom: { id: PB, name: BOT_NAME } });
    expect((await get(`/bots/${PB}`)).body).not.toHaveProperty("promotedFrom");
  });

  it("overview, leaderboard and strategies cover one scope, live by default", async () => {
    type Item = { botId: string; mode: string };
    const activity = async (qs: string) =>
      ((await get(`/overview/activity?limit=200${qs}`)).body as { items: Item[] }).items;
    const liveItems = await activity("");
    expect(liveItems.map((a) => a.botId)).toContain(LB);
    expect(liveItems.map((a) => a.botId)).not.toContain(PB);
    expect(new Set(liveItems.map((a) => a.mode))).toEqual(new Set(["live"]));
    const paperItems = await activity("&scope=paper");
    expect(paperItems.map((a) => [a.botId, a.mode])).toContainEqual([PB, "paper"]);
    expect(paperItems.map((a) => a.botId)).not.toContain(LB);

    const markers = async (qs: string) =>
      ((await get(`/overview/markers?period=24h${qs}`)).body as { botId: string }[]).map((m) => m.botId);
    expect(await markers("")).toContain(LB);
    expect(await markers("")).not.toContain(PB);
    expect(await markers("&scope=paper")).toContain(PB);
    expect(await markers("&scope=paper")).not.toContain(LB);

    const metrics = async (qs: string) =>
      ((await get(`/leaderboard/period-metrics?period=24h${qs}`)).body as { botId: string }[]).map((m) => m.botId);
    expect(await metrics("")).not.toContain(PB);
    expect(await metrics("&scope=paper")).toEqual(expect.arrayContaining([PB, PB2]));
    expect(await metrics("&scope=paper")).not.toContain(LB);

    const roi = async (qs: string) =>
      Object.keys((await get(`/leaderboard/roi-series?period=24h&ids=${PB},${LB}${qs}`)).body as object);
    expect(await roi("")).toEqual([LB]);
    expect(await roi("&scope=paper")).toEqual([PB]);

    const equity = (await get("/overview/equity?period=24h&scope=paper")).body as { equity: string }[];
    expect(equity.at(-1)?.equity).toBe("12");

    const totalBots = async (qs: string) =>
      ((await get(`/strategies/spread-market-maker${qs}`)).body as { totalBots: number }).totalBots;
    expect(await totalBots("?scope=paper")).toBe(2);
    expect(await totalBots("")).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify((await get("/strategies?scope=paper")).body)).toContain('"totalBots":2');
  });

  it("scope takes live or paper only", async () => {
    for (const path of [
      "/overview/equity?period=24h",
      "/leaderboard/period-metrics?period=7d",
      "/overview/activity",
      "/strategies",
    ]) {
      for (const scope of ["all", "PAPER", ""]) {
        expect((await get(`${path}${path.includes("?") ? "&" : "?"}scope=${scope}`)).status, `${path} ${scope}`).toBe(
          400,
        );
      }
    }
  });

  it("notifications cover both kinds", async () => {
    const links = ((await get("/notifications")).body as { link: string | null }[]).map((n) => n.link);
    expect(links).toEqual(expect.arrayContaining([`/bots/${LB}`, `/bots/${PB}`, `/accounts/${PA}`]));
    const [paperAlert] = await api.ctx.db
      .select()
      .from(s.notifications)
      .where(eq(s.notifications.link, `/bots/${PB}`));
    expect((await call(api, "POST", `/api/v1/notifications/${paperAlert!.id}/read`, { cookie, body: {} })).status).toBe(
      204,
    );
    const [after] = await api.ctx.db.select().from(s.notifications).where(eq(s.notifications.id, paperAlert!.id));
    expect(after?.readAt).not.toBeNull();
  });

  it("the paper ledger pages newest first with signed amounts", async () => {
    const page = async (cursor?: string) => {
      const r = await get(
        `/accounts/${PA}/paper/ledger?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      expect(r.status).toBe(200);
      return r.body as { items: PaperLedgerEntry[]; nextCursor: string | null };
    };
    const p1 = await page();
    const p2 = await page(p1.nextCursor!);
    const p3 = await page(p2.nextCursor!);
    expect(p3.nextCursor).toBeNull();
    const items = [...p1.items, ...p2.items, ...p3.items];
    expect(items.map((e) => e.id)).toEqual([...LEDGER].reverse());
    expect(items.map((e) => [e.kind, e.amount])).toEqual([
      ["redeem", "0"],
      ["deposit", "2"],
      ["withdraw", "-5"],
      ["deposit", "3"],
      ["init", "100"],
    ]);
    expect((await get(`/accounts/${PA}/paper/ledger`)).body).toMatchObject({ items: expect.any(Array) });
    expect((await get(`/accounts/${LA}/paper/ledger`)).status).toBe(404);
    expect((await get(`/accounts/${PA}/paper/ledger?limit=101`)).status).toBe(400);
    expect((await get(`/accounts/${PA}/paper/ledger?kind=deposit`)).status).toBe(400);
  });

  it("virtual deposits and withdrawals: paper accounts only, valid amounts only", async () => {
    const post = (id: string, what: string, body: unknown) =>
      call(api, "POST", `/api/v1/accounts/${id}/paper/${what}`, {
        cookie,
        body,
        headers: { "idempotency-key": randomUUID() },
      });
    for (const what of ["deposit", "withdraw"]) {
      expect(await post(LA, what, { amount: "10" })).toMatchObject({
        status: 409,
        body: {
          error: {
            code: "ACTION_NOT_ALLOWED",
            message: "Only paper accounts support virtual deposits and withdrawals",
          },
        },
      });
      expect((await post(newId(), what, { amount: "10" })).status).toBe(404);
      for (const body of [{ amount: "abc" }, { amount: "0.001" }, { amount: "10", note: "x" }]) {
        expect(await post(PA, what, body), JSON.stringify(body)).toMatchObject({
          status: 400,
          body: { error: { code: "VALIDATION" } },
        });
      }
    }
  });

  it("wallet actions on a paper account are a 409", async () => {
    const notLive = {
      status: 409,
      body: {
        error: { code: "ACTION_NOT_ALLOWED", message: "Paper accounts have no wallet, credentials or approvals" },
      },
    };
    expect(await call(api, "POST", `/api/v1/accounts/${PA}/approvals`, { cookie, body: {} })).toMatchObject(notLive);
    const input = {
      name: "x",
      platform: "polymarket",
      walletAddress: hex(20),
      privateKey: hex(32),
      relayerApiKey: "k",
    };
    expect(
      await call(api, "PUT", `/api/v1/accounts/${PA}/credentials`, {
        cookie,
        body: { input, verificationId: newId() },
      }),
    ).toMatchObject(notLive);
  });

  it("names of paper accounts and bots stay taken (a clear 409, not a 500)", async () => {
    const acct = await call(api, "PATCH", `/api/v1/accounts/${LA}`, {
      cookie,
      body: { name: ACCOUNT_NAME.toUpperCase() },
    });
    expect(acct).toMatchObject({ status: 409, body: { error: { code: "NAME_TAKEN" } } });
    const bot = await call(api, "PATCH", `/api/v1/bots/${LB}`, {
      cookie,
      body: { name: ` ${BOT_NAME.toLowerCase()} ` },
    });
    expect(bot).toMatchObject({ status: 409, body: { error: { code: "NAME_TAKEN" } } });
    expect((await get(`/bots/name-available?name=${encodeURIComponent(BOT_NAME)}`)).body).toBe(false);
    expect((await get(`/accounts/name-available?name=${encodeURIComponent(ACCOUNT_NAME)}`)).body).toBe(false);
  });
});
