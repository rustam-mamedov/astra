/**
 * Archive and unarchive. Archive is refused while the bot trades and, with cash left, without `withdrawRemaining`;
 * "withdraw & archive" is one idempotent command that returns the cash to the account. An archived bot leaves the
 * default list and accepts no actions; unarchive brings it back stopped with $0.
 */
import { fromDec, type Account, type Bot, type BudgetLedgerEntry } from "@astra/shared";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Client, mmInput, startStack, waitFor, type Stack } from "./harness.js";

let st: Stack;
let c: Client;
beforeAll(async () => {
  st = await startStack();
  c = new Client(st);
});
afterAll(() => st?.close());

const code = (b: unknown) => (b as { error: { code: string; message: string } }).error;
const unallocated = async () => fromDec((await c.ok<Account>("GET", `/accounts/${st.accountId}`)).unallocated);
const listed = async (q = "") => (await c.ok<Bot[]>("GET", `/bots${q}`)).map((b) => b.id);

it("archive: refusals, withdraw & archive once, hidden, locked; unarchive back to stopped with $0", async () => {
  const r = await c.createBot(mmInput(st.accountId, "MM archive"), true);
  expect(r.status).toBe(200);
  const id = (r.body as Bot).id;
  await waitFor(async () => expect((await c.bot(id)).metrics.tradesCount).toBeGreaterThan(0), 60_000);

  // Not while running.
  const running = await c.req("POST", `/bots/${id}/archive`, { withdrawRemaining: true }, crypto.randomUUID());
  expect(running.status).toBe(409);

  // Stop & close: no orders, no positions.
  await c.ok<Bot>("POST", `/bots/${id}/stop`, { mode: "close" });
  const stopped = await waitFor(async () => {
    const x = await c.bot(id);
    expect(x.status).toBe("stopped");
    expect(x.metrics.openOrders).toBe(0);
    expect(x.metrics.openPositions).toBe(0);
    return x;
  }, 60_000);
  const cash = fromDec(stopped.metrics.cash);
  expect(cash).toBeGreaterThan(0n);

  // Cash left and no withdrawal asked: refused.
  const keep = await c.req("POST", `/bots/${id}/archive`, { withdrawRemaining: false }, crypto.randomUUID());
  expect(keep.status).toBe(409);
  expect(code(keep.body).message).toBe("Withdraw the remaining cash before archiving");

  // Withdraw & archive — a retry with the same key does not withdraw twice.
  const free = await unallocated();
  const key = crypto.randomUUID();
  const archived = await c.ok<Bot>("POST", `/bots/${id}/archive`, { withdrawRemaining: true }, key);
  expect(archived.archived).toBe(true);
  expect(fromDec(archived.metrics.cash)).toBe(0n);
  expect((await c.ok<Bot>("POST", `/bots/${id}/archive`, { withdrawRemaining: true }, key)).archived).toBe(true);
  expect((await unallocated()) - free).toBe(cash);
  const ledger = await c.ok<BudgetLedgerEntry[]>("GET", `/bots/${id}/ledger`);
  const withdrawals = ledger.filter((e) => e.type === "withdraw");
  expect(withdrawals).toHaveLength(1);
  expect(fromDec(withdrawals[0]!.amount)).toBe(cash);
  await waitFor(async () => expect((await c.logs(id)).some((l) => l.message === "Bot archived")).toBe(true), 5_000);

  // Hidden from the default list; no actions.
  expect(await listed()).not.toContain(id);
  expect(await listed("?includeArchived=true")).toContain(id);
  expect((await c.req("POST", `/bots/${id}/start`, {})).status).toBe(409);
  expect((await c.req("POST", `/bots/${id}/top-up`, { amount: "10" }, crypto.randomUUID())).status).toBe(409);

  // Unarchive: stopped with $0; a top up makes it startable again.
  const back = await c.ok<Bot>("POST", `/bots/${id}/unarchive`);
  expect(back).toMatchObject({ archived: false, status: "stopped" });
  expect(fromDec(back.metrics.cash)).toBe(0n);
  expect(await listed()).toContain(id);
  await waitFor(async () => {
    expect(
      (await c.logs(id)).some((l) => l.message === "Bot unarchived — stopped with $0 budget, top up to start it"),
    ).toBe(true);
  }, 5_000);
  const topped = await c.ok<Bot>("POST", `/bots/${id}/top-up`, { amount: "10" }, crypto.randomUUID());
  expect(fromDec(topped.metrics.cash)).toBe(fromDec("10"));
  expect((await c.ok<Bot>("POST", `/bots/${id}/start`, {})).status).toBe("running");
  await c.ok("POST", `/bots/${id}/pause`, {});
}, 180_000);
