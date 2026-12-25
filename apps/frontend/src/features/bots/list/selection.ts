import type { Bot, GroupFilter } from "@astra/shared";
import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";

/* Bulk selection on /bots: pick rows, move them to a group. */

/** What is selected and on screen: rows filtered away stay out of a bulk action. */
export function effectiveSelection(selected: ReadonlySet<string>, visible: readonly { id: string }[]): string[] {
  return visible.filter((b) => selected.has(b.id)).map((b) => b.id);
}

/** The group all `ids` are in (`none` for no group); `undefined` when they differ or nothing is selected. */
export function commonGroup(
  ids: readonly string[],
  byBot: ReadonlyMap<string, { id: string }>,
): GroupFilter | undefined {
  const of = (id: string) => byBot.get(id)?.id ?? "none";
  if (ids.length === 0) return undefined;
  const first = of(ids[0]!);
  return ids.every((id) => of(id) === first) ? first : undefined;
}

/** Header checkbox state over the visible rows. */
export function headerState(count: number, visible: number): boolean | "indeterminate" {
  if (count === 0 || visible === 0) return false;
  return count === visible ? true : "indeterminate";
}

export interface BotSelection {
  /** Selected ids among `visible`, in row order. */
  ids: string[];
  /** Rows on screen (the header checkbox's "all"). */
  visible: number;
  has: (id: string) => boolean;
  toggle: (id: string, on: boolean) => void;
  /** Header checkbox: all visible on / off. */
  toggleAll: (on: boolean) => void;
  /** Deselect all and move focus to the header checkbox (the bulk bar that had it goes away). */
  clear: () => void;
  /** Callback ref of the header checkbox. */
  headerRef: (el: HTMLButtonElement | null) => void;
}

/**
 * Selection as a set of ids; cleared when `resetKey` (filters + group) changes — adjusted while rendering, as
 * `useIdempotencyKey`, so no frame shows a stale selection.
 */
export function useBotSelection(visible: readonly Bot[] | undefined, resetKey: string): BotSelection {
  const [state, setState] = useState(() => ({ key: resetKey, ids: new Set<string>() }));
  if (state.key !== resetKey) setState({ key: resetKey, ids: new Set() });
  const selected = state.key === resetKey ? state.ids : EMPTY;
  const header = useRef<HTMLButtonElement | null>(null);
  const headerRef = useCallback((el: HTMLButtonElement | null) => {
    header.current = el;
  }, []);
  return useMemo(() => {
    const rows = visible ?? [];
    const shown = new Set(rows.map((b) => b.id));
    // Ids no longer on screen (archived, moved by another tab) are dropped, so they don't come back selected.
    const update = (fn: (next: Set<string>) => void) =>
      setState((s) => {
        const next = new Set([...s.ids].filter((id) => shown.has(id)));
        fn(next);
        return { ...s, ids: next };
      });
    return {
      ids: effectiveSelection(selected, rows),
      visible: rows.length,
      has: (id) => selected.has(id),
      toggle: (id, on) => update((next) => (on ? next.add(id) : next.delete(id))),
      toggleAll: (on) =>
        update((next) => {
          next.clear();
          if (on) for (const b of rows) next.add(b.id);
        }),
      clear: () => {
        update((next) => next.clear());
        // After the bar unmounts and a closing menu / dialog has returned focus to its (gone) trigger.
        setTimeout(() => header.current?.focus(), 0);
      },
      headerRef,
    };
  }, [selected, visible, headerRef]);
}

const EMPTY: ReadonlySet<string> = new Set();

/**
 * The selection for the checkbox column (`select-cells.tsx`). Read from context, so the table's columns stay the same
 * while the selection changes (only the checkboxes re-render).
 */
export const BotSelectionContext = createContext<BotSelection | null>(null);

export function useSelection(): BotSelection {
  const sel = useContext(BotSelectionContext);
  if (!sel) throw new Error("The select column needs a BotSelectionContext");
  return sel;
}
