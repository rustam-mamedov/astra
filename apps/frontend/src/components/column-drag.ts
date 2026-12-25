import { useCallback, useEffect, useLayoutEffect, useRef, type PointerEvent, type RefObject } from "react";

/*
 * Dragging a table column by its header. Press a movable header and move the pointer 4px: the column dims,
 * a line marks the gap it will land in (only gaps between movable columns: pinned ones stay put) and a chip with its
 * name follows the pointer above the header row; letting go moves it there (not when far above or below the table),
 * Esc cancels. A plain click still sorts; the click that ends a drag does not. Mouse and pen only: on touch a long-press opens the header's menu (Move left / right) instead, and a
 * swipe scrolls the table. Nothing here is React state: the pointer is followed by moving two fixed elements, so a
 * large table is not re-rendered while dragging.
 */

const THRESHOLD = 4;
/** Distance from the scroll box's edge where dragging scrolls it, and the fastest scroll per frame. */
const EDGE = 40;
const MAX_SCROLL = 16;
/** How far above or below the table a release still drops the column. */
const AWAY = 120;

/** Elements inside a header that handle the pointer themselves (the sort button is the header's own). */
const OWN_POINTER =
  "a, input, select, textarea, label, [role=checkbox], [role=switch], [role=separator], button:not([data-col-sort])";

const LINE = "pointer-events-none fixed top-0 left-0 z-50 w-0.5 rounded-full bg-ring";
const CHIP =
  "pointer-events-none fixed top-0 left-0 z-50 flex h-7 max-w-60 items-center truncate rounded-md border border-line-strong bg-popover px-2 text-[12.5px] whitespace-nowrap text-popover-foreground shadow-md";

/** `beforeId: null` = after the last movable column. */
export type DropColumn = (id: string, beforeId: string | null) => void;

/** `onPointerDown` for a movable header (`data-col-id`, `data-col-label`, `data-col-movable`). */
export function useColumnDrag(
  tableRef: RefObject<HTMLTableElement | null>,
  onDrop: DropColumn,
): (e: PointerEvent<HTMLTableCellElement>) => void {
  const drop = useRef(onDrop);
  useLayoutEffect(() => {
    drop.current = onDrop;
  });
  const cancel = useRef<(() => void) | null>(null);
  // Unmounted mid-drag (the table replaced by an error state): nothing left on the page.
  useEffect(() => () => cancel.current?.(), []);

  return useCallback(
    (e: PointerEvent<HTMLTableCellElement>) => {
      if (e.button !== 0 || e.pointerType === "touch" || cancel.current) return;
      if ((e.target as Element).closest(OWN_POINTER)) return;
      const th = e.currentTarget;
      const table = tableRef.current;
      const id = th.dataset.colId;
      if (!table || !id) return;

      const pointerId = e.pointerId;
      const x0 = e.clientX;
      const y0 = e.clientY;
      let x = x0;
      let y = y0;
      let started = false;
      let cancelled = false;
      let target: { beforeId: string | null } | null = null;
      let frame = 0;
      let line: HTMLDivElement | undefined;
      let chip: HTMLDivElement | undefined;
      let style: HTMLStyleElement | undefined;

      const tick = () => {
        frame = requestAnimationFrame(tick);
        const box = table.parentElement ?? table;
        const boxRect = box.getBoundingClientRect();
        // Near an edge of a table that scrolls sideways: scroll, faster the closer (a still pointer keeps scrolling).
        if (box.scrollWidth > box.clientWidth) {
          const left = x - boxRect.left;
          const right = boxRect.right - x;
          if (left < EDGE) box.scrollLeft -= Math.ceil((MAX_SCROLL * (EDGE - Math.max(0, left))) / EDGE);
          else if (right < EDGE) box.scrollLeft += Math.ceil((MAX_SCROLL * (EDGE - Math.max(0, right))) / EDGE);
        }
        // Read fresh each frame: scrolling, a live update or a sticky header move the headers.
        const headers = [...(table.tHead?.rows[0]?.cells ?? [])].filter((c) => c.dataset.colMovable !== undefined);
        const rects = headers.map((h) => h.getBoundingClientRect());
        const from = headers.indexOf(th);
        // The gap the pointer is in: before the first header whose middle is right of it. The two gaps next to the
        // column itself would leave it where it is: no line there.
        const gap = rects.filter((r) => r.left + r.width / 2 < x).length;
        // Well above or below the table the drop is off: letting go there leaves the column where it is.
        const tableRect = table.getBoundingClientRect();
        const away = y < tableRect.top - AWAY || y > tableRect.bottom + AWAY;
        const noop = away || from < 0 || gap === from || gap === from + 1 || rects.length === 0;
        target = noop ? null : { beforeId: headers[gap]?.dataset.colId ?? null };
        if (line) {
          const lineX = noop ? 0 : gap < rects.length ? rects[gap]!.left : rects[rects.length - 1]!.right;
          const top = Math.max(tableRect.top, boxRect.top, 0);
          const bottom = Math.min(tableRect.bottom, boxRect.bottom, window.innerHeight);
          const shown = !noop && lineX >= boxRect.left - 1 && lineX <= boxRect.right + 1 && bottom > top;
          line.style.display = shown ? "" : "none";
          line.style.height = `${bottom - top}px`;
          line.style.transform = `translate(${Math.round(lineX - 1)}px, ${Math.round(top)}px)`;
        }
        // The chip rides just above the header row (not over the cells being aimed at), within the window.
        if (chip) {
          const head = (th.parentElement ?? th).getBoundingClientRect();
          const chipX = Math.min(x + 12, window.innerWidth - chip.offsetWidth - 8);
          const chipY = Math.max(4, head.top - chip.offsetHeight - 4);
          chip.style.transform = `translate(${Math.round(Math.max(4, chipX))}px, ${Math.round(chipY)}px)`;
        }
      };

      const start = () => {
        started = true;
        try {
          th.setPointerCapture(pointerId);
        } catch {
          // The pointer is already gone: the next pointerup / cancel ends the drag.
        }
        line = document.createElement("div");
        line.className = LINE;
        line.style.display = "none";
        chip = document.createElement("div");
        chip.className = CHIP;
        chip.textContent = th.dataset.colLabel ?? id;
        document.body.append(line, chip);
        // The column dims (header and cells; not the full-width empty-state / expanded rows) without re-rendering it.
        style = document.createElement("style");
        style.textContent = `table[data-col-dragging] > * > tr > :nth-child(${th.cellIndex + 1}):not([colspan]) { opacity: 0.5; }`;
        document.head.append(style);
        table.dataset.colDragging = "";
        if (table.tHead) table.tHead.dataset.colDrag = "";
        document.documentElement.classList.add("cursor-grabbing", "select-none");
        tick();
      };

      /** Takes the drag's marks off the page (on Esc the button is still down: the release is still ours). */
      const clear = () => {
        cancelAnimationFrame(frame);
        line?.remove();
        chip?.remove();
        style?.remove();
        delete table.dataset.colDragging;
        if (table.tHead) delete table.tHead.dataset.colDrag;
        document.documentElement.classList.remove("cursor-grabbing", "select-none");
        try {
          if (th.hasPointerCapture(pointerId)) th.releasePointerCapture(pointerId);
        } catch {
          // Detached header.
        }
      };

      const finish = (commit: boolean) => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onCancel, true);
        window.removeEventListener("keydown", onKey, true);
        cancel.current = null;
        if (!started) return;
        if (!cancelled) clear();
        // The click that ends a drag (a cancelled one too) must not sort; any later click must.
        const swallow = (ev: MouseEvent) => {
          ev.stopPropagation();
          ev.preventDefault();
          stopSwallowing();
        };
        const stopSwallowing = () => window.removeEventListener("click", swallow, true);
        window.addEventListener("click", swallow, true);
        setTimeout(stopSwallowing, 0);
        if (commit && !cancelled && target) drop.current(id, target.beforeId);
      };

      const onMove = (ev: globalThis.PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        x = ev.clientX;
        y = ev.clientY;
        if (!started && Math.hypot(x - x0, y - y0) >= THRESHOLD) start();
      };
      const onUp = (ev: globalThis.PointerEvent) => {
        if (ev.pointerId === pointerId) finish(true);
      };
      const onCancel = (ev: globalThis.PointerEvent) => {
        if (ev.pointerId === pointerId) finish(false);
      };
      // Esc drops the drag but not the press: the release that follows still ends it (and its click doesn't sort).
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key !== "Escape" || !started || cancelled) return;
        ev.preventDefault();
        ev.stopPropagation();
        cancelled = true;
        clear();
      };
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onCancel, true);
      window.addEventListener("keydown", onKey, true);
      cancel.current = () => finish(false);
    },
    [tableRef],
  );
}
