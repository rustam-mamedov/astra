import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { TestConnectionLine } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { ApiError } from "../../common/errors.js";
import type { CommandsService } from "../http/commands.service.js";
import type { ReadService } from "../read/read.service.js";
import { AccountsController } from "./accounts.controller.js";

/** A reply that keeps what the controller sends. */
function fakeReply() {
  const r = {
    sent: undefined as unknown,
    status: () => r,
    header: () => r,
    send: (body: unknown) => {
      r.sent = body;
      return r;
    },
  };
  return r;
}

async function lines(body: unknown): Promise<TestConnectionLine[]> {
  let text = "";
  for await (const chunk of body as Readable) text += String(chunk);
  return text
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as TestConnectionLine);
}

const input = { name: "A", platform: "polymarket", walletAddress: "0x", privateKey: "0x", relayerApiKey: "k" } as never;

describe("test connection stream", () => {
  it("reports a failure after the first progress line on the step in flight", async () => {
    const commands = {
      send: (_: string, __: unknown, o: { onProgress: (p: unknown) => void }) => {
        o.onProgress({ step: "wallet", state: "ok" });
        o.onProgress({ step: "signer", state: "running" });
        return Promise.reject(new ApiError("ACCOUNT_NOT_TRADABLE", "Engine went away"));
      },
    } as unknown as CommandsService;
    const reply = fakeReply();
    await new AccountsController({} as ReadService, commands).testConnection(reply as never, { input });
    const out = await lines(reply.sent);
    expect(out.at(-1)).toEqual({ type: "result", ok: false, error: "Engine went away", failedStep: "signer" });
  });
});

describe("paper account routes", () => {
  const IDEM = randomUUID();
  const req = (key?: string) => ({ headers: key ? { "idempotency-key": key } : {} }) as never;
  const setup = (kind: "live" | "paper") => {
    const sent: [string, unknown, unknown][] = [];
    const read = {
      assertPaperAccount: async () => {
        if (kind !== "paper")
          throw new ApiError("ACTION_NOT_ALLOWED", "Only paper accounts support virtual deposits and withdrawals");
      },
      assertLiveAccount: async () => {
        if (kind === "paper")
          throw new ApiError("ACTION_NOT_ALLOWED", "Paper accounts have no wallet, credentials or approvals");
      },
      getAccount: async (id: string) => ({ id, kind }),
    } as unknown as ReadService;
    const commands = {
      send: async (type: string, payload: unknown, opts: unknown) => {
        sent.push([type, payload, opts]);
        return { accountId: "acc-new" };
      },
    } as unknown as CommandsService;
    return { sent, ctrl: new AccountsController(read, commands) };
  };

  it("create sends account.createPaper under the idempotency key and returns the account", async () => {
    const { sent, ctrl } = setup("paper");
    expect(await ctrl.createPaper(req(IDEM), { name: "Sandbox", initialBalance: "10000" })).toEqual({
      id: "acc-new",
      kind: "paper",
    });
    expect(sent).toEqual([
      ["account.createPaper", { input: { name: "Sandbox", initialBalance: "10000" } }, { id: IDEM }],
    ]);
  });

  it("an out-of-range amount is a 400 VALIDATION and nothing is sent", async () => {
    const { sent, ctrl } = setup("paper");
    await expect(ctrl.createPaper(req(IDEM), { name: "X", initialBalance: "0.5" })).rejects.toMatchObject({
      code: "VALIDATION",
      message: "Starting balance must be between $1 and $10,000,000",
    });
    await expect(ctrl.paperDeposit(req(IDEM), "a1", { amount: "10000000.01" })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(ctrl.paperWithdraw(req(IDEM), "a1", { amount: "0.001" })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    expect(sent).toEqual([]);
  });

  it("requires the idempotency key", async () => {
    const { ctrl } = setup("paper");
    await expect(ctrl.paperDeposit(req(), "a1", { amount: "5" })).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("deposit and withdraw send their command; on a live account they are a 409", async () => {
    const paper = setup("paper");
    await paper.ctrl.paperDeposit(req(IDEM), "a1", { amount: "5" });
    await paper.ctrl.paperWithdraw(req(IDEM), "a1", { amount: "2.5" });
    expect(paper.sent.map(([t, p]) => [t, p])).toEqual([
      ["account.paperDeposit", { accountId: "a1", input: { amount: "5" } }],
      ["account.paperWithdraw", { accountId: "a1", input: { amount: "2.5" } }],
    ]);
    const live = setup("live");
    await expect(live.ctrl.paperDeposit(req(IDEM), "a1", { amount: "5" })).rejects.toMatchObject({
      code: "ACTION_NOT_ALLOWED",
      message: "Only paper accounts support virtual deposits and withdrawals",
    });
    expect(live.sent).toEqual([]);
  });

  it("credentials, approvals and a connection test of a paper account are a 409", async () => {
    const { sent, ctrl } = setup("paper");
    await expect(ctrl.setupApprovals("a1")).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    await expect(ctrl.updateCredentials("a1", { input, verificationId: "v" })).rejects.toMatchObject({
      code: "ACTION_NOT_ALLOWED",
    });
    await expect(ctrl.testConnection(fakeReply() as never, { input, accountId: "a1" })).rejects.toMatchObject({
      code: "ACTION_NOT_ALLOWED",
    });
    expect(sent).toEqual([]);
  });
});
