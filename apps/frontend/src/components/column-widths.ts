import { useCallback, useState } from "react";

/*
 * User-resized table columns. A column keeps its automatic width until the user drags its edge; from
 * then on it is exactly that wide and its content truncates. Widths are a per-viewer convenience, so they live in
 * localStorage under the table's key; an unreadable or blocked store just means automatic widths.
 */

export const MIN_COLUMN_WIDTH = 48;
export const MAX_COLUMN_WIDTH = 960;
/** Arrow-key step of a focused resize handle; Shift+arrow is 4×. */
export const COLUMN_WIDTH_STEP = 16;

const PREFIX = "astra.columns.v1.";

export type ColumnWidths = Readonly<Record<string, number>>;

export function clampWidth(w: number): number {
  return Math.round(Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, w)));
}

/** Parses a stored value; anything malformed is dropped, widths are clamped. */
export function parseWidths(raw: string | null): ColumnWidths {
  if (!raw) return {};
  try {
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Record<string, number> = {};
    for (const [id, w] of Object.entries(v)) {
      if (typeof w === "number" && Number.isFinite(w)) out[id] = clampWidth(w);
    }
    return out;
  } catch {
    return {};
  }
}

function load(key: string | undefined): ColumnWidths {
  if (!key) return {};
  try {
    return parseWidths(localStorage.getItem(PREFIX + key));
  } catch {
    return {};
  }
}

function save(key: string | undefined, widths: ColumnWidths): void {
  if (!key) return;
  try {
    if (Object.keys(widths).length === 0) localStorage.removeItem(PREFIX + key);
    else localStorage.setItem(PREFIX + key, JSON.stringify(widths));
  } catch {
    // Private mode / blocked storage: the widths still apply until the page is reloaded.
  }
}

/** `null` resets a column to its automatic width; `persist: false` while a drag is in progress. */
export type SetColumnWidth = (id: string, width: number | null, persist?: boolean) => void;

/** User widths of a table's columns, persisted under `storageKey` (in memory only without one). */
export function useColumnWidths(storageKey: string | undefined): [ColumnWidths, SetColumnWidth] {
  const [state, setState] = useState(() => ({ key: storageKey, widths: load(storageKey) }));
  // A different table in the same component instance (e.g. tab switch reusing the element) loads its own widths.
  let widths = state.widths;
  if (state.key !== storageKey) {
    widths = load(storageKey);
    setState({ key: storageKey, widths });
  }
  const set = useCallback<SetColumnWidth>(
    (id, width, persist = true) =>
      setState((prev) => {
        const next: Record<string, number> = { ...prev.widths };
        if (width === null) delete next[id];
        else next[id] = clampWidth(width);
        if (persist) save(prev.key, next);
        return { key: prev.key, widths: next };
      }),
    [],
  );
  return [widths, set];
}
