import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  COLUMN_WIDTH_STEP,
  MAX_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  clampWidth,
  type SetColumnWidth,
} from "@/components/column-widths";
import { cn } from "@/lib/utils";

/**
 * Width of a cell's content as laid out (text, icons, charts), plus the cell's padding. Text clipped by a sized
 * column still has its full width.
 */
function contentWidth(cell: HTMLElement, skip?: Element): number {
  const range = document.createRange();
  let left = Infinity;
  let right = -Infinity;
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode: (n) =>
      n === skip
        ? NodeFilter.FILTER_REJECT
        : n.nodeType === Node.TEXT_NODE || n instanceof SVGSVGElement || n instanceof HTMLImageElement
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP,
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    let r: DOMRect;
    if (n.nodeType === Node.TEXT_NODE) {
      if (!n.textContent?.trim()) continue;
      range.selectNodeContents(n);
      r = range.getBoundingClientRect();
    } else r = (n as Element).getBoundingClientRect();
    if (r.width === 0) continue;
    left = Math.min(left, r.left);
    right = Math.max(right, r.right);
  }
  if (right < left) return 0;
  const style = getComputedStyle(cell);
  return right - left + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
}

/** Narrowest a column of numbers may get: its widest value, header included (a cut number reads as another one). */
function contentFloor(th: HTMLTableCellElement, handle: Element): number {
  let widest = contentWidth(th, handle);
  for (const row of th.closest("table")?.tBodies[0]?.rows ?? []) {
    const cell = row.cells[th.cellIndex];
    // Skeleton, empty-state and expanded rows span the table.
    if (cell && cell.colSpan === 1) widest = Math.max(widest, contentWidth(cell));
  }
  return Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, Math.ceil(widest)));
}

/**
 * Right edge of a resizable header cell: drag to set the column's width (the edge follows the pointer, the columns on
 * its left stay put: see `freeze`), double-click to go back to the automatic width; focusable, ←/→ resize (Shift: 4×).
 * A column of numbers (`fitContent`) does not get narrower than its values.
 */
export function ResizeHandle({
  columnId,
  label,
  fitContent,
  width,
  setWidth,
  freeze,
  reset,
}: {
  columnId: string;
  label: string;
  fitContent: boolean;
  width: number | undefined;
  setWidth: SetColumnWidth;
  freeze: () => void;
  reset: () => void;
}) {
  const [dragging, setDragging] = useState(false);
  const [measured, setMeasured] = useState<number>();
  const drag = useRef<{ x: number; start: number; last: number; min: number; moved: boolean; frame: number } | null>(
    null,
  );
  const ref = useRef<HTMLDivElement>(null);

  // The width on screen (a cell's min-width or leftover table width can make it wider than the one set).
  const current = (el: HTMLElement) => el.parentElement?.getBoundingClientRect().width ?? width ?? MIN_COLUMN_WIDTH;
  const floor = (el: HTMLElement) =>
    fitContent && el.parentElement instanceof HTMLTableCellElement
      ? contentFloor(el.parentElement, el)
      : MIN_COLUMN_WIDTH;

  // Screen readers get the width on screen: also of an automatic column, or a column of numbers grown past its own.
  useLayoutEffect(() => {
    const th = ref.current?.parentElement;
    if (!th || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setMeasured(Math.round(th.getBoundingClientRect().width)));
    ro.observe(th);
    return () => ro.disconnect();
  }, []);

  // Unmounted mid-drag (the table replaced by an error state): no pending update, no resize cursor left on the page.
  useEffect(
    () => () => {
      if (!drag.current) return;
      cancelAnimationFrame(drag.current.frame);
      document.documentElement.classList.remove("cursor-col-resize", "select-none");
    },
    [],
  );

  const end = (el: HTMLElement, pointerId: number) => {
    const d = drag.current;
    if (!d) return;
    cancelAnimationFrame(d.frame);
    drag.current = null;
    setDragging(false);
    document.documentElement.classList.remove("cursor-col-resize", "select-none");
    if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId);
    // A click without movement (or a double-click's first click) leaves the column as it is.
    if (d.moved) setWidth(columnId, d.last);
  };

  return (
    <div
      ref={ref}
      role="separator"
      aria-orientation="vertical"
      aria-label={`Resize ${label} column`}
      aria-valuemin={MIN_COLUMN_WIDTH}
      aria-valuemax={MAX_COLUMN_WIDTH}
      aria-valuenow={measured ?? width}
      tabIndex={0}
      title="Drag to resize · double-click to reset"
      className="group/resize absolute top-0 -right-1.5 z-[1] flex h-full w-3 cursor-col-resize touch-none justify-center outline-none select-none pointer-coarse:-right-2.5 pointer-coarse:w-5"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const el = e.currentTarget;
        el.setPointerCapture(e.pointerId);
        const start = Math.round(current(el));
        drag.current = { x: e.clientX, start, last: start, min: floor(el), moved: false, frame: 0 };
        freeze();
        setDragging(true);
        document.documentElement.classList.add("cursor-col-resize", "select-none");
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        const next = Math.max(d.min, clampWidth(d.start + e.clientX - d.x));
        if (next === d.last) return;
        d.last = next;
        d.moved = true;
        cancelAnimationFrame(d.frame);
        d.frame = requestAnimationFrame(() => setWidth(columnId, next, false));
      }}
      onPointerUp={(e) => end(e.currentTarget, e.pointerId)}
      onPointerCancel={(e) => end(e.currentTarget, e.pointerId)}
      onLostPointerCapture={(e) => end(e.currentTarget, e.pointerId)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => {
        e.stopPropagation();
        reset();
      }}
      onKeyDown={(e) => {
        // Alt+←/→ moves the column (the header handles it), not its width.
        if (e.altKey) return;
        const dir = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
        if (dir === 0) return;
        e.preventDefault();
        const el = e.currentTarget;
        freeze();
        setWidth(columnId, Math.max(floor(el), current(el) + dir * COLUMN_WIDTH_STEP * (e.shiftKey ? 4 : 1)));
      }}
    >
      <span
        aria-hidden
        className={cn(
          "h-full w-px bg-line-strong opacity-0 transition-opacity group-hover/thead:opacity-100 group-data-[col-drag]/thead:opacity-0! group-hover/resize:w-0.5 group-hover/resize:bg-ring group-focus-visible/resize:w-0.5 group-focus-visible/resize:bg-ring group-focus-visible/resize:opacity-100",
          dragging && "w-0.5 bg-ring opacity-100",
        )}
      />
    </div>
  );
}
