/**
 * Local files of the persister, both in `${JOURNAL_DIR}` (a docker volume on the local disk):
 * - `deadletter.ndjson` — records Postgres refused deterministically; one line per record, lossless JSON
 *   (`json.ts`), replayed after a fix by `scripts/replay-deadletter.ts`;
 * - `pending_halts.json` — bots whose risk-reducing status change was dead-lettered, or still unsaved when the engine
 *   stopped: Postgres does not know they were halted, so on restart the engine reads this file and does not resume them
 *   until a manual decision.
 * Written by the io worker (synchronous I/O is fine off the engine thread) and, once it has exited, by the engine that
 * shuts down; read by the engine at start.
 */
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PersistRecord, PersistRecordKind } from "../ports.js";
import { appendLines, replaceFile } from "./files.js";
import { encodeJson } from "./json.js";
import type { PersistErrorInfo } from "./protocol.js";

export const DEADLETTER_FILE = "deadletter.ndjson";
const PENDING_HALTS_FILE = "pending_halts.json";

/** Bot statuses that reduce risk: their loss must not let a bot resume after restart. */
const RISK_REDUCING_STATUSES: ReadonlySet<string> = new Set(["paused", "stopping", "stopped", "error"]);

export interface DeadletterLine {
  /** ISO time of dead-lettering. */
  ts: string;
  batch: number;
  kind: PersistRecordKind;
  groups: string[] | null;
  error: PersistErrorInfo;
  record: PersistRecord;
}

/** Appends and fsyncs: dead letters are rare, and they are the only copy of the data. */
export function appendDeadletter(dir: string, lines: readonly DeadletterLine[]): void {
  if (lines.length === 0) return;
  mkdirSync(dir, { recursive: true });
  appendLines(
    join(dir, DEADLETTER_FILE),
    lines.map((l) => encodeJson(l)),
  );
}

export interface PendingHalt {
  botId: string;
  /** The risk-reducing status that did not reach Postgres. */
  status: string;
  statusReason: string | null;
  errorMessage: string | null;
  /** Epoch ms of dead-lettering, or of the shutdown. */
  ts: number;
  /** Why the record is not in Postgres. */
  error: string;
}

/** `pending_halts.json`, version 1: `{ "v": 1, "bots": { "<botId>": PendingHalt } }` — latest halt per bot. */
export interface PendingHaltsFile {
  v: 1;
  bots: Record<string, PendingHalt>;
}

/** Bots whose last status among `records` (oldest first) is a risk-reducing one: what a failed flush must not lose. */
export function lostHalts(records: Iterable<PersistRecord>, error: string, now = Date.now()): PendingHalt[] {
  const last = new Map<string, PendingHalt | null>();
  for (const rec of records) {
    if (rec.kind !== "bot.update" && rec.kind !== "bot.insert") continue;
    const [id, fields] = rec.kind === "bot.update" ? [rec.id, rec.set] : [rec.row.id, rec.row];
    if (fields.status !== undefined) last.set(String(id), haltOf(rec, error, now));
  }
  return [...last.values()].filter((h) => h !== null);
}

/** The risk-reducing status carried by a record, if any. */
export function haltOf(rec: PersistRecord, error: string, now = Date.now()): PendingHalt | null {
  let id: unknown;
  let fields: Record<string, unknown>;
  if (rec.kind === "bot.update") [id, fields] = [rec.id, rec.set];
  else if (rec.kind === "bot.insert") [id, fields] = [rec.row.id, rec.row];
  else return null;
  const status = fields.status;
  if (typeof status !== "string" || !RISK_REDUCING_STATUSES.has(status)) return null;
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    botId: String(id),
    status,
    statusReason: str(fields.statusReason),
    errorMessage: str(fields.errorMessage),
    ts: now,
    error,
  };
}

/**
 * Engine start: bots that must stay halted. A missing file is an empty map; an unreadable one throws —
 * resuming a bot that was stopped for a reason nobody can read is the unsafe direction.
 */
export async function loadPendingHalts(dir: string): Promise<Map<string, PendingHalt>> {
  let text: string;
  try {
    text = await readFile(join(dir, PENDING_HALTS_FILE), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw err;
  }
  const parsed = JSON.parse(text) as Partial<PendingHaltsFile>;
  if (parsed.v !== 1 || typeof parsed.bots !== "object" || parsed.bots === null) {
    throw new Error(`${PENDING_HALTS_FILE}: unsupported format`);
  }
  return new Map(Object.entries(parsed.bots));
}

/**
 * Read-modify-write under the single writer (see the file header): adds `add`, removes `remove`. A halt is removed only
 * while it is the one the caller read: written again since, its status was refused once more and must be kept.
 */
export async function updatePendingHalts(
  dir: string,
  add: readonly PendingHalt[],
  remove: readonly Pick<PendingHalt, "botId" | "ts">[] = [],
): Promise<void> {
  const cur = await loadPendingHalts(dir);
  for (const h of add) cur.set(h.botId, h);
  for (const h of remove) if (cur.get(h.botId)?.ts === h.ts) cur.delete(h.botId);
  const file: PendingHaltsFile = { v: 1, bots: Object.fromEntries(cur) };
  mkdirSync(dir, { recursive: true });
  replaceFile(join(dir, PENDING_HALTS_FILE), JSON.stringify(file, null, 2) + "\n");
}
