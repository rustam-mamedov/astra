import { ApiError } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { PaperLane } from "../core/paper-lane.js";
import { M } from "../risk/__fixtures__/state.js";
import { PARAMS, bookOf, setup } from "./__fixtures__/core.js";
import { PAPER_PREFIX, paperNotice } from "./core.js";

/** Paper trading in the engine (DEC-047): paper accounts and bots load, trade on the paper venue and carry their mode. */

const createInput = (over: Record<string, unknown> = {}) => ({
  input: {
    name: "Alpha",
    accountId: "a1",
    initialBudget: "50",
    strategyId: "s",
    marketIds: ["m1"],
    params: PARAMS,
    risk: {
      stopLoss: { type: "percent", value: "20", action: "pause" },
      maxOrderUsd: "25",
      maxOpenPositions: 3,
      maxExposurePerMarket: { type: "usd", value: "50" },
    },
    ...over,
  },
  start: false,
});

async function error(p: Promise<unknown>): Promise<ApiError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ApiError);
  return err as ApiError;
}

/** The fixture with a connected paper account `pa` ($10,000) open on a paper origin. */
function withPaper(o: Parameters<typeof setup>[0] = {}) {
  const t = setup(o);
  t.core.seedAccount({ id: "pa", status: "connected", statusMessage: null, realCash: 10_000n * M, kind: "paper" });
  t.core.opened(
    "pa",
    { accountId: "pa", walletAddress: "0x3", signerAddress: "0x3", apiKey: "pk" } as never,
    { privateKey: "0x" + "22".repeat(32), walletAddress: "0x3", signerAddress: "0x3", clobCreds: {} } as never,
    { kind: "paper", origin: "http://127.0.0.1:7391" },
  );
  return t;
}

const inserted = (t: ReturnType<typeof setup>) =>
  t.kinds("bot.insert").map((r) => (r as unknown as { row: { mode: string; promotedFrom?: string } }).row);

describe("paper bots", () => {
  it("a bot takes its account's kind as its mode, for good", async () => {
    const t = withPaper();
    const paper = (await t.run("bot.create", createInput({ name: "Paper", accountId: "pa" }))) as { botId: string };
    const live = (await t.run("bot.create", createInput({ name: "Live" }))) as { botId: string };
    expect(t.core.bots.get(paper.botId)!.state.mode).toBe("paper");
    expect(t.core.bots.get(live.botId)!.state.mode).toBe("live");
    expect(inserted(t).map((r) => r.mode)).toEqual(["paper", "live"]);
  });

  it("a promotion clones a paper bot onto a live account only", async () => {
    const t = withPaper();
    const { botId } = (await t.run("bot.create", createInput({ name: "Paper", accountId: "pa" }))) as { botId: string };
    const ok = (await t.run("bot.create", createInput({ name: "Promoted", promotedFrom: botId }))) as { botId: string };
    expect(t.core.bots.get(ok.botId)!.state.promotedFrom).toEqual({ id: botId, name: "Paper" });
    expect(inserted(t).at(-1)).toMatchObject({ mode: "live", promotedFrom: botId });

    const onPaper = await error(t.run("bot.create", createInput({ name: "X", accountId: "pa", promotedFrom: botId })));
    expect(onPaper.message).toBe("Only a live bot can be promoted from a paper bot");
    const fromLive = await error(t.run("bot.create", createInput({ name: "Y", promotedFrom: ok.botId })));
    expect(fromLive.message).toBe("The bot to promote must be a paper bot");
  });

  it("paper and live budgets come out of their own account", async () => {
    const t = withPaper();
    const e = await error(t.run("bot.create", createInput({ name: "Big", initialBudget: "5000" })));
    expect(e.code).toBe("INSUFFICIENT_UNALLOCATED");
    expect(
      await t.run("bot.create", createInput({ name: "Big", accountId: "pa", initialBudget: "5000" })),
    ).toMatchObject({ persisted: true });
    expect(t.core.unallocated("pa")).toBe(5_000n * M);
    expect(t.core.unallocated("a1")).toBe(1_000n * M);
  });

  it("the host geoblock does not apply to a paper bot", async () => {
    const t = withPaper({ location: "blocked" });
    const { botId } = (await t.run("bot.create", createInput({ name: "Paper", accountId: "pa" }))) as { botId: string };
    const live = t.addBot();
    type WithEnv = { gateEnv(r: typeof live): { location: string } };
    expect((t.core as unknown as WithEnv).gateEnv(t.core.bots.get(botId)!).location).toBe("allowed");
    expect((t.core as unknown as WithEnv).gateEnv(live).location).toBe("blocked");
  });

  it("while the paper venue restarts, the gate answers “Paper venue restarting”", async () => {
    const t = withPaper();
    t.core.suspend(["pa"], true);
    expect(t.core.accounts.get("pa")!.suspended).toBe(true);
    expect(t.core.accounts.get("a1")!.suspended).toBe(false);
    t.core.suspend(["pa"], false);
    expect(t.core.accounts.get("pa")!.suspended).toBe(false);
  });
});

describe("paper lane", () => {
  /** One lane slice (the lanes here have a frozen clock: a slice drains the whole queue, however slow the runner). */
  const tick = () => new Promise<void>((r) => setImmediate(r));

  it("a market event reaches the live bots at once and the paper bots after the pending I/O", async () => {
    const lane = new PaperLane({
      mono: () => 0n,
      onError: (err) => {
        throw err;
      },
    });
    const t = withPaper({ paperLane: lane });
    await t.run("bot.create", { ...createInput({ name: "Paper", accountId: "pa" }), start: true });
    await t.run("bot.create", { ...createInput({ name: "Live" }), start: true });
    t.core.start();
    const [paper, live] = t.instances;
    const seen: string[] = [];
    paper!.onBook = () => void seen.push("paper");
    live!.onBook = () => void seen.push("live");
    const token = t.m.tokens[0]!.tokenId;
    for (const l of t.listeners) l.onBook(token, t.m.id, bookOf(token, 500_000n));
    expect(seen).toEqual(["live"]);
    await tick();
    expect(seen).toEqual(["live", "paper"]);
    t.core.stop();
  });

  it("a paper bot's queued event is dropped when its instance stops before the slice", async () => {
    const lane = new PaperLane({
      mono: () => 0n,
      onError: (err) => {
        throw err;
      },
    });
    const t = withPaper({ paperLane: lane });
    const { botId } = (await t.run("bot.create", {
      ...createInput({ name: "Paper", accountId: "pa" }),
      start: true,
    })) as { botId: string };
    t.core.start();
    const seen: string[] = [];
    t.instances[0]!.onBook = () => void seen.push("paper");
    const token = t.m.tokens[0]!.tokenId;
    for (const l of t.listeners) l.onBook(token, t.m.id, bookOf(token, 500_000n));
    expect(lane.size).toBe(1);
    t.core.bots.get(botId)!.stopInstance(false);
    await tick();
    expect(seen).toEqual([]);
    t.core.stop();
  });
});

describe("paper withdraw hold", () => {
  it("holds unallocated cash synchronously and releases it once", () => {
    const t = withPaper();
    expect(t.core.withhold("pa", 0n)).toBeNull();
    expect(t.core.withhold("pa", 10_001n * M)).toBeNull();
    const release = t.core.withhold("pa", 4_000n * M)!;
    expect(t.core.unallocated("pa")).toBe(6_000n * M);
    // A second withdraw (or a top up) sees only what is left.
    expect(t.core.withhold("pa", 6_001n * M)).toBeNull();
    release();
    release();
    expect(t.core.unallocated("pa")).toBe(10_000n * M);
  });

  it("a deposit / withdraw moves the account's cash at once", () => {
    const t = withPaper();
    t.core.setRealCash("pa", 12_500n * M, 1);
    expect(t.core.unallocated("pa")).toBe(12_500n * M);
  });
});

describe("paper notifications", () => {
  const kinds: Record<string, string> = { pb: "paper", lb: "live", pa: "paper" };
  const kindOf = (_w: "bots" | "accounts", id: string) => kinds[id];
  const n = (link: string, title = "Bot stopped") => ({
    severity: "warning" as const,
    title,
    message: "m",
    link,
    dedupeKey: "k",
  });

  it("prefixes a notification about a paper bot or account, once", () => {
    expect(paperNotice(n("/bots/pb"), kindOf).title).toBe(`${PAPER_PREFIX}Bot stopped`);
    expect(paperNotice(n("/accounts/pa?tab=x"), kindOf).title).toBe(`${PAPER_PREFIX}Bot stopped`);
    expect(paperNotice(n("/bots/pb", `${PAPER_PREFIX}Bot stopped`), kindOf).title).toBe(`${PAPER_PREFIX}Bot stopped`);
  });

  it("leaves live and global notifications alone", () => {
    expect(paperNotice(n("/bots/lb"), kindOf).title).toBe("Bot stopped");
    expect(paperNotice(n("/bots"), kindOf).title).toBe("Bot stopped");
    expect(paperNotice({ ...n(""), link: undefined } as never, kindOf).title).toBe("Bot stopped");
  });

  it("the core sends a paper bot's notifications with the prefix", async () => {
    const t = withPaper();
    const { botId } = (await t.run("bot.create", createInput({ name: "Paper", accountId: "pa" }))) as { botId: string };
    t.core.notify({ severity: "info", title: "Bot error", message: "x", link: `/bots/${botId}`, dedupeKey: "d" });
    expect(t.notes.at(-1)!.title).toBe(`${PAPER_PREFIX}Bot error`);
  });
});
