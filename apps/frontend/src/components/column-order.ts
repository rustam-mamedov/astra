import type { ColumnDef } from "@tanstack/react-table";
import { useCallback, useMemo, useState } from "react";
import { columnDefId, leafColumns } from "@/components/table-sorting";

/*
 * The column order the user set in a table by dragging headers (DEC-058), kept across reloads like the
 * widths and the sort: a per-viewer convenience in localStorage under the table's key. Pinned columns (`meta.pin`:
 * the selection checkbox and rank first, row actions last) are never moved and never stored. The stored list may name
 * columns the table doesn't show right now (a hidden optional Leaderboard metric): they keep their place and come back
 * there. A column with no stored place (new, or never shown before) goes right after the nearest column that precedes
 * it by default. Nothing stored, or an unreadable / blocked store → the default order.
 */

const PREFIX = "astra.order.v1.";
/** More than any table has: a cap on what a tampered value can hold. */
const MAX_ENTRIES = 64;

/** Parses a stored value; `undefined` when absent or malformed (→ the default order). Duplicates are dropped. */
export function parseOrder(raw: string | null): string[] | undefined {
  if (raw === null) return undefined;
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v) || v.length > MAX_ENTRIES || !v.every((id) => typeof id === "string")) return undefined;
    return [...new Set(v as string[])];
  } catch {
    return undefined;
  }
}

function load(key: string | undefined): string[] | undefined {
  if (!key) return undefined;
  try {
    return parseOrder(localStorage.getItem(PREFIX + key));
  } catch {
    return undefined;
  }
}

function save(key: string | undefined, order: readonly string[] | undefined): void {
  if (!key) return;
  try {
    if (order === undefined) localStorage.removeItem(PREFIX + key);
    else localStorage.setItem(PREFIX + key, JSON.stringify(order.slice(0, MAX_ENTRIES)));
  } catch {
    // Private mode / blocked storage: the order still applies until the page is reloaded.
  }
}

/**
 * The full order of movable columns: the stored ids (on screen or not, pinned ones dropped), with each movable column
 * not in it inserted right after its nearest default-order predecessor already placed (at the start when none is).
 * Inserted in default order, so a run of new columns keeps its own order.
 */
export function mergeOrder(
  stored: readonly string[] | undefined,
  movable: readonly string[],
  pinned: ReadonlySet<string>,
): string[] {
  if (!stored) return [...movable];
  const out = stored.filter((id) => !pinned.has(id));
  const placed = new Set(out);
  movable.forEach((id, i) => {
    if (placed.has(id)) return;
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const k = out.indexOf(movable[j]!);
      if (k >= 0) {
        at = k + 1;
        break;
      }
    }
    out.splice(at, 0, id);
    placed.add(id);
  });
  return out;
}

/** `full` with `id` moved right before `beforeId` (`null`: to the end). Other ids keep their places. */
export function moveBefore(full: readonly string[], id: string, beforeId: string | null): string[] {
  if (id === beforeId) return [...full];
  const out = full.filter((x) => x !== id);
  const at = beforeId === null ? -1 : out.indexOf(beforeId);
  out.splice(at < 0 ? out.length : at, 0, id);
  return out;
}

/**
 * The full stored order after moving `id` (on screen, as in `present`) right before `beforeId` on screen, or right after
 * the last column on screen for `null` (absent ones after it keep their places); `undefined` when nothing changes or
 * either column is not on screen.
 */
export function applyMove(
  full: readonly string[],
  present: ReadonlySet<string>,
  id: string,
  beforeId: string | null,
): string[] | undefined {
  if (!present.has(id) || (beforeId !== null && !present.has(beforeId))) return undefined;
  let next: string[];
  if (beforeId === null) {
    const last = full.findLast((x) => present.has(x));
    if (last === undefined || last === id) return undefined;
    next = full.filter((x) => x !== id);
    next.splice(next.indexOf(last) + 1, 0, id);
  } else next = moveBefore(full, id, beforeId);
  return next.every((x, i) => x === full[i]) ? undefined : next;
}

export interface ColumnOrder {
  /** Every leaf column id in on-screen order (TanStack's `columnOrder`): pinned start, movable, pinned end. */
  order: string[];
  /** Movable columns on screen, in order. */
  movable: string[];
  /** The movable columns are in their default order. */
  isDefault: boolean;
  /** Moves a column right before another one on screen (`null`: after the last movable column). */
  move: (id: string, beforeId: string | null) => void;
  /** Back to the default order; drops the stored one. */
  reset: () => void;
}

/** The table's column order, persisted under `storageKey` (in memory only without one). */
export function useColumnOrder<T>(storageKey: string | undefined, columns: readonly ColumnDef<T>[]): ColumnOrder {
  const [state, setState] = useState(() => ({ key: storageKey, stored: load(storageKey) }));
  // A different table in the same component instance (e.g. the compact and full trades tables) loads its own order.
  let stored = state.stored;
  if (state.key !== storageKey) {
    stored = load(storageKey);
    setState({ key: storageKey, stored });
  }

  // Keyed by the ids, not the column array: a feature may rebuild its columns on every render, and TanStack recomputes
  // every row's cells when the `columnOrder` array changes.
  const start: string[] = [];
  const middle: string[] = [];
  const end: string[] = [];
  for (const c of leafColumns(columns)) {
    const id = columnDefId(c);
    if (id === undefined) continue;
    const pin = c.meta?.pin;
    (pin === "start" ? start : pin === "end" ? end : middle).push(id);
  }
  const idKey = [start.join("\n"), middle.join("\n"), end.join("\n")].join("\n\n");
  const ids = useMemo(() => {
    const [s, m, e] = idKey.split("\n\n").map((part) => (part ? part.split("\n") : []));
    return { start: s!, movable: m!, end: e!, pinned: new Set([...s!, ...e!]) };
  }, [idKey]);

  const result = useMemo(() => {
    const present = new Set(ids.movable);
    const movable = mergeOrder(stored, ids.movable, ids.pinned).filter((id) => present.has(id));
    return {
      order: [...ids.start, ...movable, ...ids.end],
      movable,
      isDefault: movable.every((id, i) => id === ids.movable[i]),
    };
  }, [ids, stored]);

  const move = useCallback(
    (id: string, beforeId: string | null) =>
      setState((prev) => {
        const next = applyMove(mergeOrder(prev.stored, ids.movable, ids.pinned), new Set(ids.movable), id, beforeId);
        if (!next) return prev;
        save(prev.key, next);
        return { ...prev, stored: next };
      }),
    [ids],
  );
  const reset = useCallback(
    () =>
      setState((prev) => {
        save(prev.key, undefined);
        return { ...prev, stored: undefined };
      }),
    [],
  );

  return { ...result, move, reset };
}
