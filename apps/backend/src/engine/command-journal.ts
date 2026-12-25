import { eq } from "drizzle-orm";
import type { CommandJournal, CommandOutcome, JournalEntry } from "../bus/command-consumer.js";
import { SECRET_COMMANDS } from "../bus/commands.js";
import type { EngineCommand, EngineReply } from "../bus/envelope.js";
import type { Db } from "../db/client.js";
import { commandLog } from "../db/schema.js";
import type { PersistWriter } from "./ports.js";

/**
 * `command_log` through the persister: the start row joins the command's group, so it is written in the
 * same batch transaction as the command's bot / ledger / order records; the finish row merges into it (or updates
 * the committed row). Lookups read Postgres directly (a repeat after the Redis reply cache is gone).
 */
export class PersistCommandJournal implements CommandJournal {
  constructor(
    private readonly db: Db,
    private readonly persist: Pick<PersistWriter, "enqueue">,
    private readonly now: () => number = Date.now,
  ) {}

  async lookup(id: string): Promise<JournalEntry | null> {
    const [row] = await this.db
      .select({
        type: commandLog.type,
        fp: commandLog.fingerprint,
        outcome: commandLog.outcome,
        result: commandLog.result,
        error: commandLog.error,
      })
      .from(commandLog)
      .where(eq(commandLog.id, id))
      .limit(1);
    if (!row) return null;
    const outcome = row.outcome as CommandOutcome | null;
    const reply: EngineReply | null =
      outcome === null
        ? null
        : row.error
          ? { id, ok: false, error: row.error as NonNullable<EngineReply["error"]> }
          : { id, ok: true, result: row.result ?? undefined };
    return { type: row.type, fp: row.fp, outcome, reply };
  }

  begin(cmd: EngineCommand, fp: string): void {
    this.persist.enqueue(
      {
        kind: "commandLog",
        row: {
          id: cmd.id,
          type: cmd.type,
          payload: SECRET_COMMANDS.has(cmd.type) ? {} : cmd.payload,
          fingerprint: fp,
          outcome: null,
          result: null,
          error: null,
          issuedAt: new Date(cmd.issuedAt),
          finishedAt: null,
        },
      },
      cmd.id,
    );
  }

  finish(id: string, reply: EngineReply, outcome: CommandOutcome): void {
    this.persist.enqueue({
      kind: "commandLog",
      row: {
        id,
        outcome,
        result: reply.ok ? (reply.result ?? null) : null,
        error: reply.ok ? null : (reply.error ?? null),
        finishedAt: new Date(this.now()),
      },
    });
  }
}
