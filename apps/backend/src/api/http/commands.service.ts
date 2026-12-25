import { Injectable } from "@nestjs/common";
import type { CommandPayload, CommandType } from "../../bus/commands.js";
import type { SendOptions } from "../../bus/command-client.js";
import { ApiContext } from "../context.js";

/**
 * Mutations are engine commands. Every engine reply for an entity mutation carries the
 * entity id; the api answers with the entity re-read from Postgres (the engine persists before replying).
 */
@Injectable()
export class CommandsService {
  constructor(private readonly ctx: ApiContext) {}

  send<T extends CommandType>(type: T, payload: CommandPayload<T>, opts?: SendOptions): Promise<unknown> {
    return this.ctx.commands.send(type, payload, opts);
  }

  /** Best-effort publication of an api-owned change through the engine (so it gets a channel seq). */
  async relay(
    channel: string,
    event: { type: string } & Record<string, unknown>,
    ...more: ({ type: string } & Record<string, unknown>)[]
  ): Promise<void> {
    try {
      await this.ctx.commands.send("evt.relay", more.length > 0 ? { channel, event, more } : { channel, event });
    } catch (err) {
      this.ctx.log.debug({ err: String(err), channel, type: event.type }, "event relay skipped");
    }
  }
}

/** Id field of a command result (`{ botId }`, `{ accountId }`), falling back to the known id. */
export function resultId(result: unknown, key: string, fallback?: string): string | undefined {
  if (result && typeof result === "object" && typeof (result as Record<string, unknown>)[key] === "string") {
    return (result as Record<string, string>)[key];
  }
  return fallback;
}
