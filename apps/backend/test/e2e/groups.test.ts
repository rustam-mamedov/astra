/**
 * Bot groups (DEC-056): api-owned folders, a bot in at most one. CRUD with case-insensitive unique names and a
 * 50-group limit; `move` is all or nothing; deleting a group leaves its bots in no group; `POST /bots` joins a group;
 * the overview activity / equity take `?group=`; every change is relayed as `{type:"groups"}` on `system`.
 */
import { GROUPS_MAX, type ActivityItem, type Bot, type BotGroup, type Page, type RtEvent } from "@astra/shared";
import type { Socket } from "socket.io-client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { connectSocket } from "../integration/helpers.js";
import { Client, mmInput, startStack, waitFor, type Stack } from "./harness.js";

let st: Stack;
let c: Client;
let socket: Socket;
const events: RtEvent[] = [];

beforeAll(async () => {
  st = await startStack();
  c = new Client(st);
  socket = await connectSocket(st.api, { cookie: st.cookie });
  socket.on("event", (e: RtEvent) => events.push(e));
  await socket.emitWithAck("subscribe", { channel: "system" });
});

afterAll(async () => {
  socket?.close();
  await st?.close();
});

const err = (b: unknown) => (b as { error: { code: string; message: string } }).error;
const groupEvents = () => events.filter((e) => e.channel === "system" && e.event.type === "groups").length;
const groups = () => c.ok<BotGroup[]>("GET", "/groups");
const create = (name: string) => c.req("POST", "/groups", { name });
const MISSING = "01900000-0000-7000-8000-00000000dead";

async function stoppedBot(name: string, groupId?: string): Promise<string> {
  const r = await c.req(
    "POST",
    "/bots",
    { input: mmInput(st.accountId, name, { initialBudget: "10" }), start: false, groupId },
    crypto.randomUUID(),
  );
  expect(r.status).toBe(200);
  return (r.body as Bot).id;
}

it("CRUD: trimmed unique names (any case), rename, delete → its bots in no group; relayed", async () => {
  const before = groupEvents();
  const core = await c.ok<BotGroup>("POST", "/groups", { name: "  Core " });
  expect(core).toMatchObject({ name: "Core", botIds: [] });
  await waitFor(() => expect(groupEvents()).toBe(before + 1), 5_000);

  const dup = await create("core");
  expect(dup.status).toBe(409);
  expect(err(dup.body)).toEqual({ code: "NAME_TAKEN", message: "A group named “core” already exists" });
  expect((await create("")).status).toBe(400);
  expect((await create("x".repeat(33))).status).toBe(400);
  expect((await c.req("POST", "/groups", { name: "A", extra: 1 })).status).toBe(400);

  const exp = await c.ok<BotGroup>("POST", "/groups", { name: "Exp 10" });
  expect((await c.req("PATCH", `/groups/${exp.id}`, { name: "CORE" })).status).toBe(409);
  // Its own name in another case is a rename, not a clash.
  const renames = groupEvents();
  expect((await c.ok<BotGroup>("PATCH", `/groups/${exp.id}`, { name: "exp 10" })).name).toBe("exp 10");
  await waitFor(() => expect(groupEvents()).toBe(renames + 1), 5_000);
  await c.ok<BotGroup>("POST", "/groups", { name: "Exp 2" });
  expect((await groups()).map((g) => g.name)).toEqual(["Core", "Exp 2", "exp 10"]);
  expect((await c.req("PATCH", `/groups/${MISSING}`, { name: "Z" })).status).toBe(404);
  expect((await c.req("PATCH", "/groups/nope", { name: "Z" })).status).toBe(404);

  const bot = await stoppedBot("G crud", exp.id);
  expect((await groups()).find((g) => g.id === exp.id)?.botIds).toEqual([bot]);
  const n = groupEvents();
  expect((await c.req("DELETE", `/groups/${exp.id}`)).status).toBe(204);
  await waitFor(() => expect(groupEvents()).toBe(n + 1), 5_000);
  expect((await c.req("DELETE", `/groups/${exp.id}`)).status).toBe(404);
  expect((await groups()).some((g) => g.botIds.includes(bot))).toBe(false);
  expect((await c.bot(bot)).id).toBe(bot);
});

it("move: all or nothing, re-move, ungroup with null; a new bot joins its group, an unknown group is refused", async () => {
  const a = await c.ok<BotGroup>("POST", "/groups", { name: "Move A" });
  const b = await c.ok<BotGroup>("POST", "/groups", { name: "Move B" });
  const x = await stoppedBot("G move x");
  const y = await stoppedBot("G move y", a.id);
  const members = async (id: string) => (await groups()).find((g) => g.id === id)?.botIds.toSorted();

  // An unknown bot or group changes nothing.
  expect((await c.req("POST", "/groups/move", { botIds: [x, MISSING], groupId: a.id })).status).toBe(404);
  expect((await c.req("POST", "/groups/move", { botIds: [x], groupId: MISSING })).status).toBe(404);
  expect(await members(a.id)).toEqual([y]);
  expect((await c.req("POST", "/groups/move", { botIds: [], groupId: a.id })).status).toBe(400);

  const moves = groupEvents();
  const moved = await c.ok<BotGroup[]>("POST", "/groups/move", { botIds: [x, y, x], groupId: b.id });
  await waitFor(() => expect(groupEvents()).toBe(moves + 1), 5_000);
  expect(moved.find((g) => g.id === b.id)?.botIds.toSorted()).toEqual([x, y].toSorted());
  expect(await members(a.id)).toEqual([]);
  await c.ok("POST", "/groups/move", { botIds: [y], groupId: null });
  expect(await members(b.id)).toEqual([x]);

  // POST /bots with a group: validated up front, so an unknown one creates nothing.
  const names = async () => (await c.ok<Bot[]>("GET", "/bots")).map((bot) => bot.name);
  const bad = await c.req(
    "POST",
    "/bots",
    { input: mmInput(st.accountId, "G ghost"), start: false, groupId: MISSING },
    crypto.randomUUID(),
  );
  expect(bad.status).toBe(400);
  expect(err(bad.body).message).toBe("That group no longer exists");
  expect(await names()).not.toContain("G ghost");
  // A retry with the same key does not undo a move made since — to another group or out of any.
  const key = crypto.randomUUID();
  const body = { input: mmInput(st.accountId, "G retry", { initialBudget: "10" }), start: false, groupId: a.id };
  const creates = groupEvents();
  const z = ((await c.req("POST", "/bots", body, key)).body as Bot).id;
  expect(await members(a.id)).toEqual([z]);
  await waitFor(() => expect(groupEvents()).toBe(creates + 1), 5_000);
  await c.ok("POST", "/groups/move", { botIds: [z], groupId: b.id });
  expect(((await c.req("POST", "/bots", body, key)).body as Bot).id).toBe(z);
  expect(await members(a.id)).toEqual([]);
  await c.ok("POST", "/groups/move", { botIds: [z], groupId: null });
  expect(((await c.req("POST", "/bots", body, key)).body as Bot).id).toBe(z);
  expect((await groups()).some((g) => g.botIds.includes(z))).toBe(false);
});

it(`at most ${GROUPS_MAX} groups`, async () => {
  const have = (await groups()).length;
  for (let i = have; i < GROUPS_MAX; i++) expect((await create(`Limit ${i}`)).status).toBe(200);
  const over = await create("One too many");
  expect(over.status).toBe(409);
  expect(err(over.body)).toMatchObject({
    code: "ACTION_NOT_ALLOWED",
    message: `You can have up to ${GROUPS_MAX} groups`,
  });
  for (const g of (await groups()).filter((g) => g.name.startsWith("Limit "))) await c.ok("DELETE", `/groups/${g.id}`);
});

it("overview activity and equity filter by ?group=", async () => {
  const g = await c.ok<BotGroup>("POST", "/groups", { name: "Traders" });
  const inside = (
    (
      await c.req(
        "POST",
        "/bots",
        { input: mmInput(st.accountId, "G in"), start: true, groupId: g.id },
        crypto.randomUUID(),
      )
    ).body as Bot
  ).id;
  const outside = ((await c.createBot(mmInput(st.accountId, "G out"), true)).body as Bot).id;
  const activity = async (q: string) =>
    (await c.ok<Page<ActivityItem>>("GET", `/overview/activity?limit=200${q}`)).items.map((i) => i.botId);
  await waitFor(async () => {
    const all = await activity("");
    expect(all).toContain(inside);
    expect(all).toContain(outside);
  }, 90_000);
  expect(new Set(await activity(`&group=${g.id}`))).toEqual(new Set([inside]));
  const none = await activity("&group=none");
  expect(none).toContain(outside);
  expect(none).not.toContain(inside);
  expect(await activity(`&group=${MISSING}`)).toEqual([]);
  expect((await c.req("GET", "/overview/activity?group=all")).status).toBe(400);

  const equity = (q: string) => c.ok<unknown[]>("GET", `/overview/equity?period=24h${q}`);
  await waitFor(async () => {
    expect((await equity(`&group=${g.id}`)).length).toBeGreaterThan(0);
    expect((await equity("&group=none")).length).toBeGreaterThan(0);
  }, 30_000);
  const empty = await c.ok<BotGroup>("POST", "/groups", { name: "Empty" });
  expect((await equity("")).length).toBeGreaterThan(0);
  expect(await equity(`&group=${empty.id}`)).toEqual([]);
  expect(await equity(`&group=${MISSING}`)).toEqual([]);
  for (const id of [inside, outside]) await c.ok("POST", `/bots/${id}/pause`, {});
});
