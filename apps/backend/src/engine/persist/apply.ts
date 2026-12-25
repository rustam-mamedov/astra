/**
 * Record → SQL of the io worker. A batch is validated (`prepare`), sorted into the FK-safe
 * table order and written by `applyPrepared` as multi-row `INSERT … ON CONFLICT` statements, one per kind and
 * column set. Rows are keyed by the drizzle property names of their table.
 */
import {
  eq,
  getTableColumns,
  getTableName,
  inArray,
  sql,
  type ExtractTablesWithRelations,
  type SQL,
} from "drizzle-orm";
import type { PgColumn, PgDatabase, PgTable } from "drizzle-orm/pg-core";
import type { PostgresJsQueryResultHKT } from "drizzle-orm/postgres-js";
import type { schema } from "../../db/client.js";
import { activity, botLogs, equityPoints } from "../../db/schema-partitioned.js";
import {
  accountReconciliations,
  botConfigVersions,
  bots,
  budgetLedger,
  commandLog,
  markets,
  orders,
  positions,
  redemptions,
  series,
  systemState,
  trades,
} from "../../db/schema.js";
import type { PersistRecord, PersistRecordKind } from "../ports.js";
import type { DeadRecord, PersistErrorInfo } from "./protocol.js";

/** A transaction or a savepoint of one. */
export type Exec = PgDatabase<PostgresJsQueryResultHKT, typeof schema, ExtractTablesWithRelations<typeof schema>>;

type Row = Record<string, unknown>;

/**
 * Order of kinds inside a batch transaction, parents before children (FK-safe): markets / series → bots →
 * orders → positions → trades → ledger → config versions → command log → equity / logs / activity.
 */
export const KIND_ORDER: readonly PersistRecordKind[] = [
  "series",
  "market",
  "bot.insert",
  "bot.update",
  "systemState",
  "redemption",
  "order",
  "position",
  "trade",
  "ledger",
  "ledger.delete",
  "configVersion",
  "commandLog",
  "reconciliation",
  "equity",
  "log",
  "activity",
];

const RANK = new Map(KIND_ORDER.map((k, i) => [k, i]));

const TABLES: Record<PersistRecordKind, PgTable> = {
  series,
  market: markets,
  "bot.insert": bots,
  "bot.update": bots,
  order: orders,
  position: positions,
  trade: trades,
  ledger: budgetLedger,
  "ledger.delete": budgetLedger,
  configVersion: botConfigVersions,
  commandLog,
  systemState,
  redemption: redemptions,
  reconciliation: accountReconciliations,
  equity: equityPoints,
  log: botLogs,
  activity,
};

const COLUMNS = new Map<PgTable, Record<string, PgColumn>>(
  [...new Set(Object.values(TABLES))].map((t) => [t, getTableColumns(t) as Record<string, PgColumn>]),
);

/** Columns an INSERT must provide: NOT NULL without a default. */
const REQUIRED = new Map<PgTable, string[]>(
  [...COLUMNS].map(([t, cols]) => [
    t,
    Object.entries(cols)
      .filter(([, c]) => c.notNull && !c.hasDefault)
      .map(([k]) => k),
  ]),
);

/** Postgres accepts at most 65 535 bind parameters per statement. */
const MAX_PARAMS = 60_000;

/** A record the worker refuses before any SQL (unknown column, money as `number`, missing key). */
export class RecordError extends Error {
  readonly code = "RECORD";
}

export interface Prepared {
  /** Index in the batch. */
  index: number;
  kind: PersistRecordKind;
  /** Normalized row (`bot.update`: the `set`). */
  row: Row;
  /** `bot.update` / `ledger.delete` only. */
  id?: string;
}

/**
 * Validates and normalizes the rows: timestamps as epoch ms / ISO / `Date` → `Date`; `int8` columns take
 * `bigint`, or a safe-integer `number` unless the column is money (`*_micros`); `undefined` = not set.
 * Returns the valid records in table order, and the refused ones.
 */
export function prepare(records: readonly PersistRecord[]): { ok: Prepared[]; bad: DeadRecord[] } {
  const ok: Prepared[] = [];
  const bad: DeadRecord[] = [];
  records.forEach((rec, index) => {
    try {
      ok.push(prepareOne(rec, index));
    } catch (err) {
      bad.push({ index, kind: rec.kind, error: errorInfo(err) });
    }
  });
  ok.sort((a, b) => (RANK.get(a.kind) as number) - (RANK.get(b.kind) as number) || a.index - b.index);
  return { ok, bad };
}

function prepareOne(rec: PersistRecord, index: number): Prepared {
  const table = TABLES[rec.kind];
  if (!table) throw new RecordError(`unknown record kind "${String(rec.kind)}"`);
  const cols = COLUMNS.get(table) as Record<string, PgColumn>;
  if (rec.kind === "bot.update") {
    if (typeof rec.id !== "string" || rec.id === "") throw new RecordError("bot.update: id is required");
    return { index, kind: rec.kind, row: normalize(rec.kind, cols, rec.set), id: rec.id };
  }
  if (rec.kind === "ledger.delete") {
    if (typeof rec.id !== "string" || rec.id === "") throw new RecordError("ledger.delete: id is required");
    return { index, kind: rec.kind, row: {}, id: rec.id };
  }
  const row = normalize(rec.kind, cols, rec.row);
  const required =
    rec.kind === "equity" ? ["botId", "ts"] : rec.kind === "log" || rec.kind === "activity" ? ["id", "ts"] : ["id"];
  for (const k of required)
    if (row[k] === undefined || row[k] === null) throw new RecordError(`${rec.kind}: ${k} is required`);
  return { index, kind: rec.kind, row };
}

function normalize(kind: PersistRecordKind, cols: Record<string, PgColumn>, src: Row): Row {
  if (typeof src !== "object" || src === null) throw new RecordError(`${kind}: row is not an object`);
  const out: Row = {};
  for (const k of Object.keys(src)) {
    const v = src[k];
    if (v === undefined) continue;
    const col = cols[k];
    if (!col) throw new RecordError(`${kind}: unknown column "${k}"`);
    out[k] = v === null ? null : convert(kind, k, col, v);
  }
  return out;
}

function convert(kind: PersistRecordKind, key: string, col: PgColumn, v: unknown): unknown {
  switch (col.columnType) {
    case "PgTimestamp": {
      const d = v instanceof Date ? v : typeof v === "number" || typeof v === "string" ? new Date(v) : null;
      if (!d || Number.isNaN(d.getTime())) throw new RecordError(`${kind}.${key}: invalid timestamp`);
      return d;
    }
    case "PgBigInt64":
      if (typeof v === "bigint") return v;
      if (typeof v === "number" && Number.isSafeInteger(v) && !col.name.endsWith("_micros")) return BigInt(v);
      throw new RecordError(`${kind}.${key}: expected bigint`);
    case "PgJsonb":
      return jsonSafe(v);
    default:
      return v;
  }
}

/** `jsonb` values (log context, params, command payloads): micros as decimal strings, like the API. */
function jsonSafe(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (typeof v !== "object" || v === null || v instanceof Date) return v;
  if (Array.isArray(v)) {
    const out = v.map(jsonSafe);
    return out.some((x, i) => x !== v[i]) ? out : v;
  }
  let out: Row | null = null;
  for (const [k, x] of Object.entries(v as Row)) {
    const y = jsonSafe(x);
    if (y !== x) (out ??= { ...(v as Row) })[k] = y;
  }
  return out ?? v;
}

/** Writes `items` (already in `KIND_ORDER`) into the open transaction. */
export async function applyPrepared(tx: Exec, items: readonly Prepared[]): Promise<void> {
  let i = 0;
  while (i < items.length) {
    const kind = (items[i] as Prepared).kind;
    let j = i + 1;
    while (j < items.length && (items[j] as Prepared).kind === kind) j++;
    await HANDLERS[kind](tx, items.slice(i, j));
    i = j;
  }
}

type Handler = (tx: Exec, items: Prepared[]) => Promise<void>;

const rowsOf = (items: Prepared[]) => items.map((p) => p.row);

/**
 * Upsert by `id`: every provided column is overwritten, the others keep their stored value. A row lacking a
 * column the insert needs (NOT NULL, no default; e.g. the `result` of a `command_log` row whose start was
 * committed in an earlier batch) is an `UPDATE` of an existing row; no such row → refused (dead-letter).
 */
const upsertById =
  (table: PgTable & { id: PgColumn }, sortRows?: (rows: Row[]) => Row[]): Handler =>
  async (tx, items) => {
    const rows = dedupe(
      rowsOf(items),
      (r) => String(r.id),
      (a, b) => ({ ...a, ...b }),
    );
    const required = REQUIRED.get(table) as string[];
    const full = rows.filter((r) => required.every((k) => r[k] !== undefined));
    await upsert(tx, table, sortRows ? sortRows(full) : full, { target: [table.id], keys: ["id"] });
    if (full.length === rows.length) return;
    for (const r of rows) {
      if (full.includes(r)) continue;
      const { id, ...set } = r;
      if (Object.keys(set).length === 0) continue;
      const hit = await tx
        .update(table)
        .set(set as never)
        .where(eq(table.id, id))
        .returning({ id: table.id });
      if (hit.length === 0) throw new RecordError(`partial row of a missing ${getTableName(table)} ${String(id)}`);
    }
  };

const HANDLERS: Record<PersistRecordKind, Handler> = {
  series: upsertById(series),
  market: upsertById(markets),
  "bot.insert": upsertById(bots),
  "bot.update": async (tx, items) => {
    for (const p of items) {
      if (Object.keys(p.row).length === 0) continue;
      const hit = await tx
        .update(bots)
        .set(p.row as never)
        .where(eq(bots.id, p.id as string))
        .returning({ id: bots.id });
      // A lost status change must not vanish silently: dead-letter it (and `pending_halts.json`).
      if (hit.length === 0) throw new RecordError(`bot.update: bot ${p.id as string} does not exist`);
    }
  },
  order: upsertById(orders),
  // Closing rows first: `positions_bot_token_open_uq` must not see a new open row next to the old one.
  position: upsertById(positions, (rows) => [
    ...rows.filter((r) => r.status !== "open"),
    ...rows.filter((r) => r.status === "open"),
  ]),
  trade: async (tx, items) => {
    const rows = rowsOf(items);
    const settle = {
      settlementStatus: sql.raw(`coalesce(excluded."settlement_status", "trades"."settlement_status")`),
      txHash: sql.raw(`coalesce(excluded."tx_hash", "trades"."tx_hash")`),
    };
    const fills = dedupe(
      rows.filter((r) => r.kind === "fill"),
      (r) => `${String(r.accountId)}|${String(r.exchangeTradeId)}|${String(r.exchangeOrderId)}`,
      mergeSettlement,
    );
    const others = dedupe(
      rows.filter((r) => r.kind !== "fill"),
      (r) => `${String(r.positionId)}|${String(r.kind)}`,
      mergeSettlement,
    );
    await upsert(tx, trades, fills, {
      target: [trades.accountId, trades.exchangeTradeId, trades.exchangeOrderId],
      keys: [],
      where: sql.raw(`kind = 'fill'`),
      set: settle,
    });
    await upsert(tx, trades, others, {
      target: [trades.positionId, trades.kind],
      keys: [],
      where: sql.raw(`kind in ('resolution', 'redeem')`),
      set: settle,
    });
  },
  ledger: (tx, items) =>
    upsert(tx, budgetLedger, rowsOf(items), {
      target: [budgetLedger.commandId],
      keys: [],
      set: {},
    }),
  "ledger.delete": async (tx, items) => {
    await tx.delete(budgetLedger).where(
      inArray(
        budgetLedger.id,
        items.map((p) => p.id as string),
      ),
    );
  },
  configVersion: (tx, items) =>
    upsert(tx, botConfigVersions, rowsOf(items), {
      target: [botConfigVersions.id],
      keys: [],
      set: {},
    }),
  commandLog: upsertById(commandLog),
  systemState: upsertById(systemState),
  redemption: upsertById(redemptions),
  reconciliation: (tx, items) =>
    upsert(tx, accountReconciliations, rowsOf(items), { target: [accountReconciliations.id], keys: [], set: {} }),
  equity: (tx, items) =>
    upsert(
      tx,
      equityPoints,
      dedupe(
        rowsOf(items),
        (r) => `${String(r.botId)}|${(r.ts as Date).getTime()}`,
        (a, b) => ({ ...a, ...b }),
      ),
      // A replayed point keeps the resolution the downsampling job gave it.
      { target: [equityPoints.botId, equityPoints.ts], keys: ["botId", "ts", "resolution"] },
    ),
  log: (tx, items) => upsert(tx, botLogs, rowsOf(items), { target: [botLogs.id, botLogs.ts], keys: [], set: {} }),
  activity: (tx, items) =>
    upsert(tx, activity, rowsOf(items), { target: [activity.id, activity.ts], keys: [], set: {} }),
};

interface Conflict {
  target: PgColumn[];
  /** Conflict-key properties, never overwritten. */
  keys: string[];
  /** Partial unique index predicate. */
  where?: SQL;
  /** `ON CONFLICT DO UPDATE SET`; `{}` = `DO NOTHING`; omitted = every provided column from `excluded`. */
  set?: Record<string, SQL>;
}

/**
 * Multi-row `INSERT … ON CONFLICT`, one statement per distinct column set (a missing column takes its default
 * on insert and is not touched on update), chunked under the bind-parameter limit.
 */
async function upsert(tx: Exec, table: PgTable, rows: Row[], c: Conflict): Promise<void> {
  if (rows.length === 0) return;
  const cols = COLUMNS.get(table) as Record<string, PgColumn>;
  for (const group of bySignature(rows)) {
    const keys = Object.keys(group[0] as Row);
    let set = c.set;
    if (!set) {
      set = {};
      for (const k of keys) if (!c.keys.includes(k)) set[k] = sql.raw(`excluded."${(cols[k] as PgColumn).name}"`);
    }
    const size = Math.max(1, Math.floor(MAX_PARAMS / Math.max(1, keys.length)));
    for (let i = 0; i < group.length; i += size) {
      const q = tx.insert(table).values(group.slice(i, i + size) as never);
      if (Object.keys(set).length === 0)
        await q.onConflictDoNothing({ target: c.target, ...(c.where ? { where: c.where } : {}) });
      else
        await q.onConflictDoUpdate({
          target: c.target,
          set: set as never,
          ...(c.where ? { targetWhere: c.where } : {}),
        });
    }
  }
}

function bySignature(rows: Row[]): Row[][] {
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const sig = Object.keys(r).sort().join(",");
    const g = groups.get(sig);
    if (g) g.push(r);
    else groups.set(sig, [r]);
  }
  return [...groups.values()];
}

/** `DO UPDATE` cannot touch one row twice in a statement: collapse rows with the same conflict key. */
function dedupe(rows: Row[], key: (r: Row) => string, merge: (a: Row, b: Row) => Row): Row[] {
  if (rows.length < 2) return rows;
  const m = new Map<string, Row>();
  for (const r of rows) {
    const k = key(r);
    const prev = m.get(k);
    m.set(k, prev ? merge(prev, r) : r);
  }
  return m.size === rows.length ? rows : [...m.values()];
}

/** A second row of the same trade only moves its settlement forward, like `ON CONFLICT` does. */
function mergeSettlement(a: Row, b: Row): Row {
  const out = { ...a };
  if (b.settlementStatus != null) out.settlementStatus = b.settlementStatus;
  if (b.txHash != null) out.txHash = b.txHash;
  return out;
}

/* ---------------------------------------------------------------- partitions */

const PARTITIONED: Partial<Record<PersistRecordKind, { table: string; step: "day" | "month" }>> = {
  log: { table: "bot_logs", step: "day" },
  equity: { table: "equity_points", step: "month" },
  activity: { table: "activity", step: "month" },
};

const DAY = 86_400_000;

/**
 * Partitions (`astra_ensure_partitions`) for the rows of a batch that hit a missing one. Only near `now`
 * (logs −2…+8 days, monthly tables ±2 months), like the api's hourly job: a wild timestamp stays an error
 * (dead-letter) instead of creating partitions far away.
 */
export async function ensurePartitionsFor(tx: Exec, items: readonly Prepared[], now = Date.now()): Promise<number> {
  const seen = new Set<string>();
  let created = 0;
  for (const p of items) {
    const part = PARTITIONED[p.kind];
    if (!part) continue;
    const ts = (p.row.ts as Date).getTime();
    const d = new Date(ts);
    let from: Date;
    let to: Date;
    if (part.step === "day") {
      if (ts < now - 2 * DAY || ts > now + 8 * DAY) continue;
      from = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
      to = new Date(from.getTime() + DAY);
    } else {
      if (ts < now - 62 * DAY || ts > now + 62 * DAY) continue;
      from = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
      to = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
    }
    const key = `${part.table}|${from.getTime()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const r = await tx.execute<{ n: number }>(
      sql`select astra_ensure_partitions(${part.table}, ${from.toISOString()}::timestamptz, ${to.toISOString()}::timestamptz, ${part.step}) as n`,
    );
    created += Number(r[0]?.n ?? 0);
  }
  return created;
}

/* ---------------------------------------------------------------- errors */

export type ErrorClass = "transient" | "partition" | "deterministic";

/**
 * Connection loss, serialization failure, deadlock, timeouts (and a server refusing connections or
 * credentials — a configuration problem is not the records' fault) are retried; a row outside every partition
 * is `partition`; the rest (constraint / check / type errors, refused records) is deterministic.
 */
const TRANSIENT_SQLSTATE = /^(08|28|3D|53|58)|^(40001|40P01|55P03|57014|57P0[1-5])$/;
const TRANSIENT_NODE = new Set([
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
  "CONNECTION_DESTROYED",
  "CONNECT_TIMEOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

/** The driver error under drizzle's `DrizzleQueryError` wrapper. */
function rootError(err: unknown): unknown {
  let e = err;
  for (let i = 0; i < 5; i++) {
    const c = (e as { cause?: unknown } | null)?.cause;
    if (c === undefined || c === null || typeof (e as { code?: unknown }).code === "string") break;
    e = c;
  }
  return e;
}

export function classifyError(err: unknown): ErrorClass {
  const e = rootError(err) as { code?: unknown; message?: unknown } | null;
  const code = typeof e?.code === "string" ? e.code : "";
  if (TRANSIENT_NODE.has(code) || (code.length === 5 && TRANSIENT_SQLSTATE.test(code))) return "transient";
  if (code === "23514" && typeof e?.message === "string" && e.message.includes("no partition of relation"))
    return "partition";
  return "deterministic";
}

export function errorInfo(err: unknown): PersistErrorInfo {
  const e = rootError(err) as {
    code?: unknown;
    message?: unknown;
    constraint_name?: unknown;
    detail?: unknown;
  } | null;
  const info: PersistErrorInfo = {
    code: typeof e?.code === "string" ? e.code : "UNKNOWN",
    message: typeof e?.message === "string" ? e.message : String(err),
  };
  if (typeof e?.constraint_name === "string") info.constraint = e.constraint_name;
  if (typeof e?.detail === "string") info.detail = e.detail;
  return info;
}
