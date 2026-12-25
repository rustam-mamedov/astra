/**
 * The account service's paper side on the real stack (the api, the command bus, the engine and
 * the paper venue worker): idempotency of create / deposit / withdraw past the reply cache and the command log
 * (the venue ledger's stored result), a reused key with another payload, `unallocated` against withdrawals and bot
 * top-ups, live accounts, the limits (checked by the engine itself, below the api's own checks), and the wallet of a
 * paper account deleted while the venue was off.
 */
import { randomUUID } from "node:crypto";
import { fromDec, type Account, type Bot } from "@astra/shared";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CommandType } from "../../src/bus/commands.js";
import { KEYS } from "../../src/bus/keys.js";
import type { PaperAccounts } from "../../src/venues/paper/account-venue.js";
import { Client, mmInput, startStack, waitFor, type Stack } from "../e2e/harness.js";
import type { Res } from "./helpers.js";

let st: Stack;
let c: Client;
beforeAll(async () => {
  st = await startStack({ env: { PAPER_ENABLED: "true", PAPER_VENUE_PORT: "0" } });
  c = new Client(st);
});
afterAll(() => st?.close({ clean: true }));

const account = (id: string) => c.ok<Account>("GET", `/accounts/${id}`);
const errorCode = (r: Res) => (r.body as { error?: { code?: string } }).error?.code;
const createPaper = (name: string, initialBalance: string, key = randomUUID()) =>
  c.req("POST", "/accounts/paper", { name, initialBalance }, key);
const deposit = (id: string, amount: string, key = randomUUID()) =>
  c.req("POST", `/accounts/${id}/paper/deposit`, { amount }, key);
const withdraw = (id: string, amount: string, key = randomUUID()) =>
  c.req("POST", `/accounts/${id}/paper/withdraw`, { amount }, key);
/** The engine directly (the api's own range checks are skipped): the account service's checks answer. */
const engine = (type: CommandType, payload: unknown, id: string = randomUUID()) =>
  st.api.ctx.commands.send(type, payload as never, { id });

/** The reply cache (10 min) and the command log both gone: only the venue ledger remembers the key. */
async function expire(key: string): Promise<void> {
  await st.redis.del(KEYS.replyCache(key));
  await st.api.ctx.db.execute(sql`delete from command_log where id = ${key}`);
}

async function paperAccount(name: string, initialBalance: string): Promise<string> {
  const r = await createPaper(name, initialBalance);
  expect(r.status).toBe(200);
  const id = (r.body as Account).id;
  await waitFor(async () => expect(await account(id)).toMatchObject({ status: "connected" }), 15_000);
  return id;
}

describe("idempotency (same key after the reply cache and the command log expired)", () => {
  it("createPaper: the same account again; another payload → 409", async () => {
    const key = randomUUID();
    const first = await createPaper("Paper idem", "1000", key);
    expect(first.status).toBe(200);
    const id = (first.body as Account).id;
    await expire(key);
    const again = await createPaper("Paper idem", "1000", key);
    expect(again.status).toBe(200);
    expect((again.body as Account).id).toBe(id);
    const rows = await st.api.ctx.db.execute<{ n: number }>(
      sql`select count(*)::int as n from accounts where name = 'Paper idem'`,
    );
    expect(rows[0]!.n).toBe(1);
    await expire(key);
    const other = await createPaper("Paper idem", "2000", key);
    expect([other.status, errorCode(other)]).toEqual([409, "IDEMPOTENCY_CONFLICT"]);
    expect(await account(id)).toMatchObject({ realCash: "1000" });
  });

  it("deposit and withdraw: the stored result, not a second transfer; another payload → 409", async () => {
    const id = await paperAccount("Paper transfers", "1000");
    const dk = randomUUID();
    expect((await deposit(id, "100", dk)).body).toMatchObject({ realCash: "1100", unallocated: "1100" });
    await expire(dk);
    expect((await deposit(id, "100", dk)).body).toMatchObject({ realCash: "1100", unallocated: "1100" });
    await expire(dk);
    const dOther = await deposit(id, "101", dk);
    expect([dOther.status, errorCode(dOther)]).toEqual([409, "IDEMPOTENCY_CONFLICT"]);

    // 800 of 1100 out: a replay must not be refused because only 300 is left (nor take another 800).
    const wk = randomUUID();
    expect((await withdraw(id, "800", wk)).body).toMatchObject({ realCash: "300", unallocated: "300" });
    await expire(wk);
    const replay = await withdraw(id, "800", wk);
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ realCash: "300", unallocated: "300" });
    await expire(wk);
    const wOther = await withdraw(id, "10", wk);
    expect([wOther.status, errorCode(wOther)]).toEqual([409, "IDEMPOTENCY_CONFLICT"]);
    // A deposit key reused for a withdrawal is another payload too.
    const cross = await withdraw(id, "100", dk);
    expect([cross.status, errorCode(cross)]).toEqual([409, "IDEMPOTENCY_CONFLICT"]);
    expect(await account(id)).toMatchObject({ realCash: "300", deposited: "1100", withdrawn: "800" });
  });
});

describe("unallocated", () => {
  let id: string;
  let bot: Bot;
  beforeAll(async () => {
    id = await paperAccount("Paper budget", "1000");
    const r = await c.createBot(mmInput(id, "Paper budget bot"), false);
    expect(r.status).toBe(200);
    bot = r.body as Bot;
    await waitFor(async () => expect(await account(id)).toMatchObject({ unallocated: "900" }));
  });

  it("a withdrawal above unallocated (but within cash) is refused and moves nothing", async () => {
    const r = await withdraw(id, "900.01");
    expect([r.status, errorCode(r)]).toEqual([409, "INSUFFICIENT_UNALLOCATED"]);
    await expect(engine("account.paperWithdraw", { accountId: id, input: { amount: "950" } })).rejects.toMatchObject({
      code: "INSUFFICIENT_UNALLOCATED",
    });
    expect(await account(id)).toMatchObject({ realCash: "1000", unallocated: "900", withdrawn: "0" });
  });

  it("a withdrawal and a bot top-up racing for the same money: exactly one wins, no double spend", async () => {
    for (let round = 0; round < 3; round++) {
      const before = await account(id);
      const free = fromDec(before.unallocated);
      // Each alone fits; together they exceed `unallocated`.
      const amount = (free / 2n + 1_000_000n) / 1_000_000n;
      const [w, t] = await Promise.all([
        withdraw(id, amount.toString()),
        c.req("POST", `/bots/${bot.id}/top-up`, { amount: amount.toString() }, randomUUID()),
      ]);
      const wins = [w, t].filter((r) => r.status === 200).length;
      expect(wins).toBe(1);
      const loser = w.status === 200 ? t : w;
      expect(errorCode(loser)).toBe("INSUFFICIENT_UNALLOCATED");
      // A won top up reaches the account's `unallocated` with the engine's next published Σ bot cash.
      await waitFor(async () => expect(fromDec((await account(id)).unallocated)).toBe(free - amount * 1_000_000n));
      const after = await account(id);
      expect(after.status).toBe("connected");
      expect(fromDec(after.unallocated)).toBeGreaterThanOrEqual(0n);
      // Top up the account again for the next round.
      expect((await deposit(id, "500")).status).toBe(200);
    }
  });
});

it("a transfer the venue has booked succeeds even when the new cash can't be read", async () => {
  const id = await paperAccount("Paper unread", "100");
  const { paperAccounts } = st.kernel as unknown as { paperAccounts: PaperAccounts };
  const venue = st.kernel.paper!;
  for (const [op, run] of [
    ["deposit", () => deposit(id, "50")],
    ["withdraw", () => withdraw(id, "120")],
  ] as const) {
    const book = venue[op].bind(venue);
    const broken = vi.spyOn(paperAccounts, "balances");
    const booked = vi.spyOn(venue, op).mockImplementation(async (...args) => {
      const r = await book(...args);
      broken.mockRejectedValueOnce(new Error("venue went away"));
      return r;
    });
    expect((await run()).status).toBe(200);
    booked.mockRestore();
    broken.mockRestore();
    // The next sync shows the money.
    await engine("account.sync", { accountId: id });
  }
  expect(await account(id)).toMatchObject({ realCash: "30", deposited: "150", withdrawn: "120" });
});

it("a deleted account takes no more bots", async () => {
  const id = await paperAccount("Paper gone", "1000");
  const kept = await c.createBot(mmInput(id, "Kept bot"), false);
  expect(kept.status).toBe(200);
  const inUse = await c.req("DELETE", `/accounts/${id}`);
  expect([inUse.status, errorCode(inUse)]).toEqual([409, "ACCOUNT_IN_USE"]);
  const botId = (kept.body as Bot).id;
  await c.ok("POST", `/bots/${botId}/archive`, { withdrawRemaining: true }, randomUUID());
  expect((await c.req("DELETE", `/accounts/${id}`)).status).toBe(204);
  await expect(engine("bot.unarchive", { botId })).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  await expect(engine("bot.create", { input: mmInput(id, "Late bot"), start: false })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

it("deposit / withdraw on a live account → 409", async () => {
  for (const r of [await deposit(st.accountId, "10"), await withdraw(st.accountId, "10")]) {
    expect(r.status).toBe(409);
  }
  await expect(
    engine("account.paperDeposit", { accountId: st.accountId, input: { amount: "10" } }),
  ).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
});

it("the wallet of a paper account deleted while the venue was off is closed when it comes up", async () => {
  // A paper account gone the way an engine with paper trading off deletes it: the row only, the wallet left open.
  const id = await paperAccount("Paper orphan", "10");
  await st.api.ctx.db.execute(sql`update accounts set deleted_at = now(), secrets = null where id = ${id}`);
  const closedAt = async () =>
    (
      await st.api.ctx.db.execute<{ closed_at: Date | null }>(
        sql`select closed_at from paper_wallets where account_id = ${id}`,
      )
    )[0]!.closed_at;
  expect(await closedAt()).toBeNull();

  await st.restartEngine();
  await waitFor(async () => expect(await closedAt()).not.toBeNull(), 30_000);
  const first = await closedAt();
  // Idempotent: the next start (and every venue restart) leaves it as it is.
  await st.restartEngine();
  await waitFor(async () => expect(st.kernel.paper?.health().up).toBe(true), 30_000);
  expect(await closedAt()).toEqual(first);
}, 120_000);

describe("limits (the engine's own checks)", () => {
  it("starting balance $1..$10,000,000", async () => {
    for (const initialBalance of ["0.99", "10000000.01"]) {
      await expect(
        engine("account.createPaper", { input: { name: `Paper limit ${initialBalance}`, initialBalance } }),
      ).rejects.toMatchObject({ code: "VALIDATION" });
      expect((await createPaper(`Paper limit ${initialBalance}`, initialBalance)).status).toBe(400);
    }
    const lo = (await engine("account.createPaper", { input: { name: "Paper min", initialBalance: "1" } })) as {
      accountId: string;
    };
    expect(await account(lo.accountId)).toMatchObject({ realCash: "1" });
  });

  it("transfers $0.01..$10,000,000 and cash at most $100,000,000", async () => {
    const id = await paperAccount("Paper whale", "10000000");
    for (const amount of ["0.009", "10000000.01"]) {
      await expect(engine("account.paperDeposit", { accountId: id, input: { amount } })).rejects.toMatchObject({
        code: "VALIDATION",
      });
      await expect(engine("account.paperWithdraw", { accountId: id, input: { amount } })).rejects.toMatchObject({
        code: "VALIDATION",
      });
    }
    for (let i = 0; i < 9; i++) await engine("account.paperDeposit", { accountId: id, input: { amount: "10000000" } });
    expect(await account(id)).toMatchObject({ realCash: "100000000" });
    await expect(engine("account.paperDeposit", { accountId: id, input: { amount: "0.01" } })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await engine("account.paperWithdraw", { accountId: id, input: { amount: "0.01" } });
    expect(await account(id)).toMatchObject({ realCash: "99999999.99" });
  });

  it("at most 20 paper accounts", async () => {
    const rows = await st.api.ctx.db.execute<{ n: number }>(
      sql`select count(*)::int as n from accounts where kind = 'paper' and deleted_at is null`,
    );
    for (let i = rows[0]!.n; i < 20; i++)
      await engine("account.createPaper", { input: { name: `Paper n${i}`, initialBalance: "1" } });
    await expect(
      engine("account.createPaper", { input: { name: "Paper 21", initialBalance: "1" } }),
    ).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    const r = await createPaper("Paper 21", "1");
    expect([r.status, errorCode(r)]).toEqual([409, "ACTION_NOT_ALLOWED"]);
  });
});
