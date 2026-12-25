import type { ColumnDef, SortingState, Updater } from "@tanstack/react-table";
import { useCallback, useMemo, useState } from "react";

/*
 * The sort the user picked in a table (DEC-057), kept across reloads like the column widths: a per-viewer
 * convenience in localStorage under the table's key. Nothing stored → the table's default sort; clearing the sort (the
 * click after descending / ascending) drops the stored one, so the table is back to its default. An unreadable or
 * blocked store just means the default sort.
 */

const PREFIX = "astra.sort.v1.";
/** More entries than any shift-click multi-sort needs: a cap on what a tampered value can hold. */
const MAX_ENTRIES = 8;

/** Parses a stored value; `undefined` when absent or malformed (→ the default sort). */
export function parseSorting(raw: string | null): SortingState | undefined {
  if (raw === null) return undefined;
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v) || v.length > MAX_ENTRIES) return undefined;
    const out: SortingState = [];
    for (const e of v) {
      if (!e || typeof e !== "object") return undefined;
      const { id, desc } = e as Record<string, unknown>;
      if (typeof id !== "string" || typeof desc !== "boolean") return undefined;
      if (!out.some((s) => s.id === id)) out.push({ id, desc });
    }
    return out;
  } catch {
    return undefined;
  }
}

function load(key: string | undefined): SortingState | undefined {
  if (!key) return undefined;
  try {
    return parseSorting(localStorage.getItem(PREFIX + key));
  } catch {
    return undefined;
  }
}

function save(key: string | undefined, sorting: SortingState): void {
  if (!key) return;
  try {
    if (sorting.length === 0) {
      localStorage.removeItem(PREFIX + key);
      return;
    }
    const entries = sorting.slice(0, MAX_ENTRIES).map(({ id, desc }) => ({ id, desc }));
    localStorage.setItem(PREFIX + key, JSON.stringify(entries));
  } catch {
    // Private mode / blocked storage: the sort still applies until the page is reloaded.
  }
}

/** Leaf columns (column groups flattened), in definition order. */
export function leafColumns<T>(columns: readonly ColumnDef<T>[]): ColumnDef<T>[] {
  return columns.flatMap((c) => ("columns" in c && c.columns ? leafColumns(c.columns) : [c]));
}

/** Id of a column as TanStack derives it: `id`, else `accessorKey` with "." → "_", else a string header. */
export function columnDefId<T>(c: ColumnDef<T>): string | undefined {
  const key = "accessorKey" in c && c.accessorKey !== undefined ? String(c.accessorKey).replace(/\./g, "_") : undefined;
  return c.id ?? key ?? (typeof c.header === "string" ? c.header : undefined);
}

/** Ids of the sortable leaf columns; like `getCanSort`, a display column (no accessor) is not sortable. */
export function sortableColumnIds<T>(columns: readonly ColumnDef<T>[]): Set<string> {
  const ids = new Set<string>();
  for (const c of leafColumns(columns)) {
    const id = columnDefId(c);
    const hasAccessor =
      ("accessorKey" in c && c.accessorKey !== undefined) || ("accessorFn" in c && c.accessorFn !== undefined);
    if (id !== undefined && hasAccessor && c.enableSorting !== false) ids.add(id);
  }
  return ids;
}

/**
 * The sort on screen: the stored one without entries of absent columns; the default when nothing is stored, or when
 * nothing of a stored sort is left.
 */
export function effectiveSorting(
  stored: SortingState | undefined,
  ids: ReadonlySet<string>,
  fallback: SortingState,
): SortingState {
  const usable = (s: SortingState) => s.filter((e) => ids.has(e.id));
  const fromStore = stored && usable(stored);
  return fromStore?.length ? fromStore : usable(fallback);
}

/**
 * The table's sort, persisted under `storageKey` (in memory only without one). Entries for columns the table doesn't
 * have right now (a hidden optional column, a renamed one) are skipped, not dropped from the store, so the sort comes
 * back with the column, unless the user picks another sort meanwhile (that one replaces it); when that leaves nothing
 * of a stored sort, the default applies meanwhile.
 */
export function useTableSorting<T>(
  storageKey: string | undefined,
  initial: SortingState,
  columns: readonly ColumnDef<T>[],
): [SortingState, (updater: Updater<SortingState>) => void] {
  // The default is taken as first given (callers pass an inline array literal on every render).
  const [state, setState] = useState(() => ({ key: storageKey, sorting: load(storageKey), initial }));
  // A different table in the same component instance (e.g. the compact and full trades tables) loads its own sort.
  let { sorting: stored, initial: fallback } = state;
  if (state.key !== storageKey) {
    stored = load(storageKey);
    fallback = initial;
    setState({ key: storageKey, sorting: stored, initial });
  }
  // Keyed by the ids, not the column array: a feature may rebuild its columns on every render.
  const idKey = [...sortableColumnIds(columns)].join("\n");
  const ids = useMemo(() => new Set(idKey.split("\n")), [idKey]);
  // Stable between renders, so TanStack's sorted row model only recomputes when the sort or the data changes.
  const sorting = useMemo(() => effectiveSorting(stored, ids, fallback), [stored, ids, fallback]);

  const set = useCallback(
    (updater: Updater<SortingState>) =>
      setState((prev) => {
        // The updater sees the sort on screen, not entries of absent columns.
        const next =
          typeof updater === "function" ? updater(effectiveSorting(prev.sorting, ids, prev.initial)) : updater;
        save(prev.key, next);
        // Cleared → the default, as after a reload.
        return { ...prev, sorting: next.length ? next : undefined };
      }),
    [ids],
  );
  return [sorting, set];
}
