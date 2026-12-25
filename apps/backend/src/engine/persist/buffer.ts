/**
 * In-memory side of the `Persister`: the not-yet-sent buffer with coalescing, the critical /
 * droppable split and the per-command groups. Pure and synchronous (engine thread, O(1) per record); the
 * transport to the io worker is `writer.ts`.
 */
import type { GroupOutcome, PersistRecord } from "../ports.js";

/** One buffered record; coalescing mutates `rec` in place, so the entry identity survives later snapshots. */
export interface Entry {
  key: string;
  rec: PersistRecord;
  droppable: boolean;
  /** Command ids waiting for this record (`waitGroup`); `null` when none. */
  groups: string[] | null;
}

/**
 * DEBUG logs, intermediate 5 s equity points and activity may be dropped. A record that belongs to a
 * group (a command waits for its commit) never is.
 */
export function isDroppable(rec: PersistRecord): boolean {
  switch (rec.kind) {
    case "equity":
      return rec.droppable === true;
    case "log":
      return rec.droppable ?? rec.row.level === "DEBUG";
    case "activity":
      return true;
    default:
      return false;
  }
}

/** Coalescing key of an equity point: `(bot_id, ts)` is the table's primary key. */
function tsKey(v: unknown): string {
  if (v instanceof Date) return String(v.getTime());
  return String(v);
}

/**
 * Pending records in arrival order, three queues:
 * - `bots` — `bot.insert` / `bot.update`, merged per id;
 * - `critical` — never dropped; full-row kinds (`order`, `position`, `trade`, `market`, `series`) replace the
 *   older snapshot of the same id, `commandLog` merges per id, the rest append;
 * - `droppable` — capped: above `droppableCap` the oldest one is evicted (`onEvict`).
 * A coalesced record keeps its position: a newer snapshot never waits behind records that came after the first.
 *
 * Every batch takes all bot and critical records together: the bots row is the aggregate
 * snapshot at batch time, so the trades / positions / ledger / `command_log` rows it already counts must commit in
 * the same transaction — a cap on them would let a bots row (cash after a fill or a top up) commit without its
 * records, and a crash then would book the fill or apply the command a second time. Only droppable records are
 * capped per batch.
 */
export class PersistBuffer {
  private readonly bots = new Map<string, Entry>();
  private readonly critical = new Map<string, Entry>();
  private readonly droppable = new Map<string, Entry>();
  private seq = 0;

  constructor(
    private readonly droppableCap: number,
    private readonly onEvict: (e: Entry) => void,
  ) {}

  /** Critical records waiting to be sent. */
  get criticalSize(): number {
    return this.bots.size + this.critical.size;
  }

  get droppableSize(): number {
    return this.droppable.size;
  }

  get size(): number {
    return this.bots.size + this.critical.size + this.droppable.size;
  }

  /** Buffers `rec`; returns `true` when `group` became a new member of an entry (the caller counts it). */
  add(rec: PersistRecord, group?: string): boolean {
    const drop = group === undefined && isDroppable(rec);
    switch (rec.kind) {
      case "bot.insert":
      case "bot.update":
        return this.addBot(rec, group);
      case "order":
      case "position":
      case "trade":
      case "market":
      case "series":
        return this.put(`${rec.kind}:${String(rec.row.id)}`, rec, false, group, false);
      case "commandLog":
        return this.put(`commandLog:${String(rec.row.id)}`, rec, false, group, true);
      case "equity":
        return this.put(`equity:${String(rec.row.botId)}:${tsKey(rec.row.ts)}`, rec, drop, group, false);
      default:
        return this.put(`#${++this.seq}`, rec, drop, group, false);
    }
  }

  /** Removes and returns the next batch: every bot and critical record plus up to `maxDroppable` droppable ones. */
  take(maxDroppable: number): Entry[] {
    const out: Entry[] = [...this.bots.values(), ...this.critical.values()];
    this.bots.clear();
    this.critical.clear();
    const limit = out.length + maxDroppable;
    for (const [k, e] of this.droppable) {
      if (out.length >= limit) break;
      out.push(e);
      this.droppable.delete(k);
    }
    return out;
  }

  *entries(): IterableIterator<Entry> {
    yield* this.bots.values();
    yield* this.critical.values();
    yield* this.droppable.values();
  }

  private addBot(
    rec: Extract<PersistRecord, { kind: "bot.insert" | "bot.update" }>,
    group: string | undefined,
  ): boolean {
    const id = String(rec.kind === "bot.update" ? rec.id : rec.row.id);
    const key = `bot:${id}`;
    const e = this.bots.get(key);
    if (!e) {
      // Own copies: later updates are merged into them in place.
      const own: PersistRecord =
        rec.kind === "bot.update"
          ? { kind: "bot.update", id, set: { ...rec.set } }
          : { kind: "bot.insert", row: { ...rec.row } };
      this.bots.set(key, {
        key,
        rec: own,
        droppable: false,
        groups: group === undefined ? null : [group],
      });
      return group !== undefined;
    }
    const cur = e.rec as Extract<PersistRecord, { kind: "bot.insert" | "bot.update" }>;
    const target = cur.kind === "bot.update" ? cur.set : cur.row;
    if (rec.kind === "bot.update") Object.assign(target, rec.set);
    else if (cur.kind === "bot.insert") Object.assign(target, rec.row);
    else e.rec = { kind: "bot.insert", row: { ...cur.set, ...rec.row } };
    return joinGroup(e, group);
  }

  private put(key: string, rec: PersistRecord, drop: boolean, group: string | undefined, merge: boolean): boolean {
    let e = this.critical.get(key);
    if (!e) {
      e = this.droppable.get(key);
      if (e && !drop) {
        // A critical snapshot of the same row (e.g. an event equity point at a 5 s tick) promotes it.
        this.droppable.delete(key);
        e.droppable = false;
        this.critical.set(key, e);
      }
    }
    if (e) {
      e.rec = merge ? mergeRows(e.rec, rec) : rec;
      return joinGroup(e, group);
    }
    const entry: Entry = {
      key,
      rec,
      droppable: drop,
      groups: group === undefined ? null : [group],
    };
    if (!drop) {
      this.critical.set(key, entry);
      return group !== undefined;
    }
    this.droppable.set(key, entry);
    if (this.droppable.size > this.droppableCap) {
      const oldest = this.droppable.values().next().value as Entry;
      this.droppable.delete(oldest.key);
      this.onEvict(oldest);
    }
    return false;
  }
}

function joinGroup(e: Entry, group: string | undefined): boolean {
  if (group === undefined) return false;
  if (e.groups === null) e.groups = [group];
  else if (!e.groups.includes(group)) e.groups.push(group);
  else return false;
  return true;
}

function mergeRows(prev: PersistRecord, next: PersistRecord): PersistRecord {
  if ("row" in prev && "row" in next) return { ...next, row: { ...prev.row, ...next.row } } as PersistRecord;
  return next;
}

interface GroupState {
  /** Entries of the group not yet committed / dead-lettered. */
  pending: number;
  dead: boolean;
  waiters: { resolve: (o: GroupOutcome) => void; timer: NodeJS.Timeout }[];
}

/**
 * Command groups: a group is settled when every record of it is committed or dead-lettered. Settled
 * outcomes are remembered (bounded, oldest forgotten first) so a late `wait` still sees a dead-letter; an
 * unknown group has nothing pending and reads as `committed`.
 */
export class GroupTracker {
  private readonly active = new Map<string, GroupState>();
  private readonly settled = new Map<string, GroupOutcome>();

  constructor(private readonly settledCap = 10_000) {}

  get activeCount(): number {
    return this.active.size;
  }

  join(group: string): void {
    const s = this.active.get(group);
    if (s) s.pending++;
    else {
      this.settled.delete(group);
      this.active.set(group, { pending: 1, dead: false, waiters: [] });
    }
  }

  /** One entry of `group` left the pipeline (committed, or dead-lettered when `dead`). */
  leave(group: string, dead: boolean): void {
    const s = this.active.get(group);
    if (!s) return;
    if (dead) s.dead = true;
    if (--s.pending > 0) return;
    this.active.delete(group);
    const outcome: GroupOutcome = s.dead ? "deadletter" : "committed";
    this.settled.set(group, outcome);
    if (this.settled.size > this.settledCap) this.settled.delete(this.settled.keys().next().value as string);
    for (const w of s.waiters) {
      clearTimeout(w.timer);
      w.resolve(outcome);
    }
  }

  wait(group: string, timeoutMs: number): Promise<GroupOutcome> {
    const s = this.active.get(group);
    if (!s) return Promise.resolve(this.settled.get(group) ?? "committed");
    return new Promise((resolve) => {
      const w = {
        resolve,
        timer: setTimeout(() => {
          const i = s.waiters.indexOf(w);
          if (i >= 0) s.waiters.splice(i, 1);
          resolve("timeout");
        }, timeoutMs),
      };
      s.waiters.push(w);
    });
  }
}
