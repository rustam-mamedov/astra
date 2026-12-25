import { ApiError } from "@astra/shared";
import type { CommandContext } from "../bus/command-consumer.js";
import type { CommandType } from "../bus/commands.js";
import type { EngineCommand } from "../bus/envelope.js";
import type { EventPublisher } from "../bus/events.js";
import type { AccountService } from "./accounts/account-service.js";

export type Handlers = { [T in CommandType]?: (cmd: EngineCommand<T>, ctx: CommandContext) => Promise<unknown> };

/**
 * Contract for every handler: validate and throw the `ApiError` rejection before applying any effect.
 * Rejections are not cached by the consumer, so the client may retry the same Idempotency-Key with corrected
 * input; a success or a crash is cached for the key's lifetime.
 *
 * Every command type has a handler once the trading core is attached (accounts here, `bot.*` in `bots/commands.ts`,
 * `system.*` in `bots/system.ts`); a missing one would answer `ACTION_NOT_ALLOWED` "Not implemented yet".
 */
export function createHandlers(events: EventPublisher, accounts?: AccountService): Handlers {
  const h: Handlers = {
    "evt.relay": async (cmd) => {
      let e = await events.publish(cmd.payload.channel, cmd.payload.event as { type: string });
      for (const x of cmd.payload.more ?? []) e = await events.publish(cmd.payload.channel, x as { type: string });
      return { seq: e.seq };
    },
  };
  if (accounts) {
    h["account.testConnection"] = (cmd, ctx) => accounts.testConnection(cmd.payload, ctx);
    h["account.create"] = (cmd) => accounts.create(cmd.payload);
    h["account.updateCredentials"] = (cmd) => accounts.updateCredentials(cmd.payload);
    h["account.setupApprovals"] = (cmd) => accounts.setupApprovals(cmd.payload);
    h["account.rename"] = (cmd) => accounts.rename(cmd.payload);
    h["account.sync"] = (cmd) => accounts.sync(cmd.payload);
    h["account.delete"] = (cmd) => accounts.delete(cmd.payload);
    // The command id (= Idempotency-Key) is the paper ledger's `op_id`.
    h["account.createPaper"] = (cmd) => accounts.paper.create(cmd.payload, cmd.id);
    h["account.paperDeposit"] = (cmd) => accounts.paper.deposit(cmd.payload, cmd.id);
    h["account.paperWithdraw"] = (cmd) => accounts.paper.withdraw(cmd.payload, cmd.id);
  }
  return h;
}

export function dispatchCommand(handlers: Handlers) {
  return async (cmd: EngineCommand, ctx: CommandContext): Promise<unknown> => {
    const h = handlers[cmd.type] as ((c: EngineCommand, x: CommandContext) => Promise<unknown>) | undefined;
    if (!h) throw new ApiError("ACTION_NOT_ALLOWED", "Not implemented yet", { reason: "Not implemented yet" });
    return h(cmd, ctx);
  };
}
