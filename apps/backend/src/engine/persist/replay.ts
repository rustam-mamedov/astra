/**
 * Dead-letter replay, used by `scripts/replay-deadletter.ts` with the engine stopped.
 *
 * `deadletter.ndjson` holds the records Postgres refused deterministically. After the cause is fixed (a migration,
 * or an edit of the line itself), each record is applied again on its own — one transaction per record, in the
 * FK-safe `KIND_ORDER`, with the partition near its timestamp created as the persister would. Each applied line moves
 * to `deadletter.replayed.ndjson` right after its commit (a rerun after a crash does not see it again); the rest (still
 * refused, unreadable, or not selected) stay in `deadletter.ndjson`, rewritten atomically. Without `apply` each record
 * is applied the same way and rolled back (a dry run).
 *
 * `bot.update` records are skipped unless `botUpdates` is set: such a record is a snapshot of the bot's aggregates at
 * the time it was refused, and applying it later overwrites whatever the engine committed since. A risk-reducing
 * status among them does not need the replay: `pending_halts.json` keeps the bot halted and the engine writes the
 * status itself at the next start.
 *
 * Records of a command or a redemption batch (`groups` set) are skipped unless `commandRecords` is set: when a
 * command's write is dead-lettered the engine reverts it in memory and answers `INTERNAL` (a created bot is
 * dropped, a top-up or withdraw undone, a risk-increasing change not applied), and a redemption batch whose row is
 * refused is dropped, so replaying their records would bring back something that did not happen (a ghost bot holding
 * budget, a ledger row for a top-up that never happened, a batch nobody submits). Only after checking the command's
 * outcome by hand (`command_log`, the bot's logs) may they be applied. Risk-reducing commands keep their effect in
 * memory; of their records, bot statuses come back from `pending_halts.json` and orders from the venue at the next
 * start, but nothing else restores a kill switch activation — its `systemState` row is applied like an ungrouped one.
 *
 * A row snapshot (order, position, redemption, market, series, system state) whose stored row is not older
 * (`updated_at`) is skipped as superseded: the engine committed a later version since, and the old one would
 * overwrite it (a filled order back to open, a redeemed position back to submitted).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PersistRecordKind } from "../ports.js";
import {
  KIND_ORDER,
  applyPrepared,
  classifyError,
  ensurePartitionsFor,
  errorInfo,
  prepare,
  type Exec,
} from "./apply.js";
import { eq } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { markets, orders, positions, redemptions, series, systemState } from "../../db/schema.js";
import { DEADLETTER_FILE, type DeadletterLine } from "./deadletter.js";
import { appendLines, replaceFile } from "./files.js";
import { decodeJson } from "./json.js";

export const REPLAYED_FILE = "deadletter.replayed.ndjson";

/** A drizzle handle with transactions (the io worker's `db`). */
export interface ReplayDb {
  transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T>;
}

export interface ReplayOptions {
  /** false = report only (the default of the script). */
  apply: boolean;
  /** Also apply `bot.update` snapshots (see above). */
  botUpdates?: boolean;
  /** Also apply records of commands the engine reverted (see above). */
  commandRecords?: boolean;
  /** Called before each record; throws to stop the run (the engine lock was lost). */
  guard?: () => void;
}

export type ReplayOutcome = "applied" | "would-apply" | "failed" | "skipped" | "unreadable";

export interface ReplayResult {
  /** 1-based line in the dead-letter file as it was read. */
  line: number;
  kind: PersistRecordKind | null;
  /** The record's id (row id, bot id for `bot.update`), if it has one. */
  id: string | null;
  outcome: ReplayOutcome;
  /** Why it was refused now (`failed`) or skipped. */
  reason: string | null;
}

const RANK = new Map(KIND_ORDER.map((k, i) => [k, i]));

/** Row snapshots upserted by id whose table keeps `updated_at` (see "superseded" above). */
const STAMPED: Partial<Record<PersistRecordKind, PgTable & { id: PgColumn; updatedAt: PgColumn }>> = {
  series,
  market: markets,
  order: orders,
  position: positions,
  redemption: redemptions,
  systemState,
};

/** A kill switch activation: a risk-reducing command whose effect the engine keeps (see above). */
function killSwitchOn(l: DeadletterLine): boolean {
  const r = l.record as { kind: string; row?: { killSwitchActivatedAt?: unknown } };
  return r.kind === "systemState" && r.row?.killSwitchActivatedAt != null;
}

function recordId(l: DeadletterLine): string | null {
  const r = l.record as { id?: unknown; row?: { id?: unknown; botId?: unknown } };
  const id = r.id ?? r.row?.id ?? r.row?.botId;
  return typeof id === "string" ? id : null;
}

export async function replayDeadletter(db: ReplayDb, dir: string, opts: ReplayOptions): Promise<ReplayResult[]> {
  const path = join(dir, DEADLETTER_FILE);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const raw = text.split("\n").filter((l) => l.trim() !== "");
  const results: ReplayResult[] = [];
  const parsed: { n: number; text: string; line: DeadletterLine }[] = [];
  raw.forEach((t, i) => {
    try {
      const line = decodeJson(t) as DeadletterLine;
      if (typeof line?.record?.kind !== "string") throw new Error("no record");
      parsed.push({ n: i + 1, text: t, line });
    } catch (err) {
      // Not the parser's message: it quotes part of the line.
      const reason = err instanceof SyntaxError ? "not valid JSON" : "not a dead-letter record";
      results.push({ line: i + 1, kind: null, id: null, outcome: "unreadable", reason });
    }
  });
  parsed.sort((a, b) => (RANK.get(a.line.record.kind) ?? 99) - (RANK.get(b.line.record.kind) ?? 99) || a.n - b.n);

  const done = new Set<number>();
  for (const { n, text, line } of parsed) {
    opts.guard?.();
    const base = { line: n, kind: line.record.kind, id: recordId(line) };
    if (line.record.kind === "bot.update" && !opts.botUpdates) {
      results.push({ ...base, outcome: "skipped", reason: "bot.update snapshot (pass --bot-updates to apply)" });
      continue;
    }
    if (line.groups && line.groups.length > 0 && !opts.commandRecords && !killSwitchOn(line)) {
      results.push({
        ...base,
        outcome: "skipped",
        reason: "record of a command or redemption batch the engine reverted (check it, then pass --command-records)",
      });
      continue;
    }
    const { ok, bad } = prepare([line.record]);
    if (bad.length > 0) {
      results.push({ ...base, outcome: "failed", reason: bad[0]!.error.message });
      continue;
    }
    try {
      if (await applyOne(db, line, ok, opts.apply)) {
        results.push({ ...base, outcome: "skipped", reason: "superseded: the stored row is not older (updated_at)" });
        continue;
      }
      if (opts.apply) {
        done.add(n);
        appendLines(join(dir, REPLAYED_FILE), [text]);
        const left = raw.filter((_, i) => !done.has(i + 1));
        replaceFile(path, left.map((l) => `${l}\n`).join(""));
      }
      results.push({ ...base, outcome: opts.apply ? "applied" : "would-apply", reason: null });
    } catch (err) {
      const info = errorInfo(err);
      // The message up to its first ':' — a cast error quotes the refused value after it.
      results.push({
        ...base,
        outcome: "failed",
        reason: `${info.code}${info.constraint ? ` ${info.constraint}` : ""}: ${info.message.split(":")[0]}`,
      });
    }
  }

  return results.sort((a, b) => a.line - b.line);
}

class DryRun extends Error {}
class Superseded extends Error {}

/**
 * One record in its own transaction; a missing partition near its timestamp is created once, as the persister
 * does. A dry run applies it the same way and rolls back, so it reports what Postgres would refuse now.
 * Returns true, applying nothing, when the stored row is as new or newer than the record.
 */
async function applyOne(
  db: ReplayDb,
  line: DeadletterLine,
  items: ReturnType<typeof prepare>["ok"],
  commit: boolean,
): Promise<boolean> {
  const table = STAMPED[line.record.kind];
  // The prepared row: the engine writes `updatedAt` as epoch ms, `prepare` makes it a `Date`.
  const row = items[0]?.row as { id?: unknown; updatedAt?: unknown } | undefined;
  const run = (partitions: boolean) =>
    db.transaction(async (tx) => {
      if (table && row?.updatedAt instanceof Date && row.id !== undefined) {
        const [have] = await (tx as Exec)
          .select({ at: table.updatedAt })
          .from(table)
          .where(eq(table.id, row.id as never));
        if (have && (have.at as Date).getTime() >= row.updatedAt.getTime()) throw new Superseded();
      }
      if (partitions) await ensurePartitionsFor(tx as Exec, items);
      await applyPrepared(tx as Exec, items);
      if (!commit) throw new DryRun();
    });
  const attempt = async (partitions: boolean): Promise<boolean> => {
    try {
      await run(partitions);
    } catch (err) {
      if (err instanceof Superseded) return true;
      if (!(err instanceof DryRun)) throw err;
    }
    return false;
  };
  try {
    return await attempt(false);
  } catch (err) {
    if (classifyError(err) !== "partition") throw err;
    return await attempt(true);
  }
}
