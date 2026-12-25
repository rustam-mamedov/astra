import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReadService } from "../read/read.service.js";
import type { ApiContext } from "../context.js";
import type { CommandsService } from "../http/commands.service.js";
import { BotsController } from "./bots.controller.js";

/** Postgres is frozen: every read of it stays open. */
const never = () => new Promise<never>(() => {});

describe("BotsController while Postgres does not answer", () => {
  const send = vi.fn(async () => ({ ok: true }));
  const read = { getBot: vi.fn(never), assertBot: vi.fn(never) };
  const ctl = new BotsController(
    { log: { warn: vi.fn() } } as unknown as ApiContext,
    read as unknown as ReadService,
    { send } as unknown as CommandsService,
  );
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it.each([
    ["pause", () => ctl.pause("b1"), ["bot.pause", { botId: "b1" }]],
    ["stop", () => ctl.stop("b1", { mode: "close" }), ["bot.stop", { botId: "b1", mode: "close" }]],
  ])("%s reaches the engine and says that the bot is halted", async (_, request, command) => {
    const answer = expect(request()).rejects.toMatchObject({
      code: "TIMEOUT",
      message: expect.stringContaining("The bot is halted"),
    });
    expect(send).toHaveBeenCalledWith(...command);
    await vi.advanceTimersByTimeAsync(2_000);
    await answer;
  });

  it("a cancel reaches the engine and does not read the database", async () => {
    await ctl.cancelOrder("b1", "o1");
    expect(send).toHaveBeenCalledWith("bot.cancelOrder", { botId: "b1", orderId: "o1" });
    expect(read.assertBot).not.toHaveBeenCalled();
  });
});
