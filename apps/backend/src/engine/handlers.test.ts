import { describe, expect, it, vi } from "vitest";
import type { EngineCommand } from "../bus/envelope.js";
import type { EventPublisher } from "../bus/events.js";
import { createHandlers, dispatchCommand } from "./handlers.js";

const cmd = (type: string, payload: unknown) =>
  ({ id: "c1", type, payload, replyTo: "r", issuedAt: Date.now(), deadlineMs: 1_000 }) as EngineCommand;
const ctx = { progress: () => {} };

describe("engine handlers without the account service", () => {
  const publish = vi.fn(async (channel: string, event: { type: string }) => ({
    channel,
    seq: { epoch: "e", n: 1 },
    event,
  }));
  const dispatch = dispatchCommand(createHandlers({ publish } as unknown as EventPublisher));

  it("relays events", async () => {
    await expect(dispatch(cmd("evt.relay", { channel: "system", event: { type: "system" } }), ctx)).resolves.toEqual({
      seq: { epoch: "e", n: 1 },
    });
    expect(publish).toHaveBeenCalledWith("system", { type: "system" });
  });

  it("relays a batch in order", async () => {
    publish.mockClear();
    await dispatch(
      cmd("evt.relay", { channel: "notifications", event: { type: "a" }, more: [{ type: "b" }, { type: "c" }] }),
      ctx,
    );
    expect(publish.mock.calls.map((c) => c[1].type)).toEqual(["a", "b", "c"]);
  });

  it("answers ACTION_NOT_ALLOWED for everything else", async () => {
    await expect(dispatch(cmd("bot.pause", { botId: "x" }), ctx)).rejects.toMatchObject({
      code: "ACTION_NOT_ALLOWED",
      message: "Not implemented yet",
    });
  });
});
