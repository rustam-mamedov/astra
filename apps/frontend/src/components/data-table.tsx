import {
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  sortingFns,
  useReactTable,
  type CellContext,
  type Column,
  type ColumnDef,
  type Row,
  type RowData,
  type SortingFn,
  type SortingState,
} from "@tanstack/react-table";
import { cmpDec, isDec } from "@astra/shared";
import { ArrowDown, ArrowUp } from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useColumnDrag } from "@/components/column-drag";
import { useColumnOrder } from "@/components/column-order";
import { ResizeHandle } from "@/components/column-resize";
import { useColumnWidths, type ColumnWidths } from "@/components/column-widths";
import { useTableSorting } from "@/components/table-sorting";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { announce } from "@/lib/announce";
import { IS_MAC, cn } from "@/lib/utils";

const INTERACTIVE = "a, button, input, select, textarea, label, [role=menuitem], [role=checkbox], [role=switch]";

/**
 * A column's cell, called as a function inside a component of stable type. `flexRender` would render the function
 * itself as the component type, so columns rebuilt with fresh closures (new lookup maps) remount every cell and drop
 * its state — a confirmation dialog opened from a row closes when accounts or markets refresh.
 */
function Cell<T extends RowData>({ ctx }: { ctx: CellContext<T, unknown> }): ReactNode {
  const def = ctx.column.columnDef.cell;
  return typeof def === "function" ? def(ctx) : (def ?? null);
}

declare module "@tanstack/react-table" {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface ColumnMeta<TData extends RowData, TValue> {
    /** Numbers are right-aligned. */
    align?: "left" | "right" | "center";
    className?: string;
    headerClassName?: string;
    /** Skeleton bar width while loading. */
    skeleton?: string;
    /** Column name for a header that is not plain text (resize handle, header menu, announcements). */
    label?: string;
    /** Kept first (`start`: selection, rank) or last (`end`: row actions) when the user reorders columns. */
    pin?: "start" | "end";
  }
}

export type { ColumnDef } from "@tanstack/react-table";

/**
 * Default sorting: money / price / ratio columns hold `Dec` strings and are compared exactly (`cmpDec`);
 * everything else sorts like TanStack's `auto` (numbers basic, strings text / alphanumeric).
 */
const autoSort: SortingFn<unknown> = (a, b, id) => {
  const x = a.getValue(id);
  const y = b.getValue(id);
  if (isDec(x) && isDec(y)) return cmpDec(x, y);
  if (typeof x === "string" || typeof y === "string") return sortingFns.alphanumeric(a, b, id);
  return sortingFns.basic(a, b, id);
};

const isIsoTime = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v);

/** Value of a column for a row, as TanStack would read it (accessorFn / accessorKey). */
function accessorValue<T>(col: ColumnDef<T>, row: T): unknown {
  if ("accessorFn" in col && col.accessorFn) return col.accessorFn(row, 0);
  if ("accessorKey" in col && col.accessorKey !== undefined)
    return (row as Record<string, unknown>)[String(col.accessorKey)];
  return undefined;
}

/**
 * Content of a user-sized cell: contributes no width of its own (so the column is exactly the width the user set,
 * never pushed wider by its content) and fills the cell; plain text ends in an ellipsis. Caps that keep an auto-sized
 * column narrow are lifted with the `sized:` variant (`max-w-[156px] sized:max-w-full`).
 */
const SIZED_CONTENT = "w-0 min-w-full overflow-hidden text-ellipsis";
/**
 * Content of a user-sized column of numbers (right-aligned): keeps its own width, so a value wider than the set width
 * (a filter cleared, a balance grown) widens the column instead of being cut into a different-looking number.
 */
const SIZED_NUMBERS = "min-w-full";

function sizedContent(align: "left" | "right" | "center" | undefined): string {
  return align === "right" ? SIZED_NUMBERS : SIZED_CONTENT;
}

/** Column name for the resize handle, the header menu and announcements. */
function columnLabel<T>(c: Column<T>): string {
  return c.columnDef.meta?.label ?? (typeof c.columnDef.header === "string" ? c.columnDef.header : c.id);
}

type MoveStep = "left" | "right" | "start" | "end";
const STEP_KEYS: Record<string, MoveStep> = { ArrowLeft: "left", ArrowRight: "right", Home: "start", End: "end" };
const ALT = IS_MAC ? "⌥" : "Alt+";

/** Columns the user can resize: not the last (it takes the remaining width), not those with a fixed `size`. */
function canResize<T>(c: Column<T>, index: number, count: number): boolean {
  return index < count - 1 && c.columnDef.enableResizing !== false && c.columnDef.size === undefined;
}

/**
 * The one table used across the app (sort, filters, empty state with a call to action, skeleton).
 * Filtering happens in the feature (URL-backed); the table sorts and renders.
 * Columns are resizable by dragging their right edge in the header (double-click resets) and movable by dragging their
 * header, Alt+←/→, or the header's right-click menu (DEC-058; `meta.pin` columns stay first / last); `storageKey` keeps
 * the widths, the order and the sort the user picked across visits.
 */
export function DataTable<T>({
  columns,
  data,
  isLoading,
  empty,
  initialSorting = [],
  onRowClick,
  rowClassName,
  renderExpanded,
  getRowId,
  skeletonRows = 5,
  className,
  stickyHeader = false,
  storageKey,
}: {
  columns: ColumnDef<T, never>[] | ColumnDef<T>[];
  data: T[] | undefined;
  isLoading?: boolean;
  empty?: ReactNode;
  /** The default sort, until the user picks one (then kept under `storageKey`). */
  initialSorting?: SortingState;
  onRowClick?: (row: T, e: React.MouseEvent) => void;
  rowClassName?: (row: T) => string | undefined;
  /** Rendered in a full-width row under an expanded row. */
  renderExpanded?: (row: Row<T>) => ReactNode;
  getRowId?: (row: T) => string;
  skeletonRows?: number;
  className?: string;
  stickyHeader?: boolean;
  /** localStorage key for the column widths, order and sort the user set; unique per table. */
  storageKey?: string;
}) {
  const [widths, setWidth] = useColumnWidths(storageKey);
  const first = data?.[0];
  const hasFirst = first !== undefined;
  // `Dec` and ISO-time columns are strings, which TanStack would sort ascending first; numbers (money) and times sort
  // descending first (the largest, the newest).
  const cols = useMemo(
    () =>
      (columns as ColumnDef<T>[]).map((c) => {
        if (c.sortDescFirst !== undefined || !hasFirst) return c;
        const v = accessorValue(c, first);
        return isDec(v) || isIsoTime(v) ? { ...c, sortDescFirst: true } : c;
      }),
    // Only the first row's value types matter, not every data change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [columns, hasFirst],
  );
  const [sorting, setSorting] = useTableSorting(storageKey, initialSorting, cols);
  const columnOrder = useColumnOrder(storageKey, cols);
  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Table v8 returns unstable functions; the compiler skips this component
  const table = useReactTable<T>({
    data: data ?? [],
    columns: cols,
    // No default `size` (TanStack's is 150): only columns that set one get a fixed width, the rest are automatic.
    defaultColumn: { sortingFn: autoSort as SortingFn<T>, size: undefined },
    state: { sorting, columnOrder: columnOrder.order },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getRowId,
    getRowCanExpand: renderExpanded ? () => true : undefined,
  });
  const leaves = table.getVisibleLeafColumns();
  const colCount = leaves.length;
  const loading = isLoading || !data;
  const widthOf = (c: Column<T>, i: number) => (canResize(c, i, colCount) ? widths[c.id] : undefined);

  const tableRef = useRef<HTMLTableElement>(null);
  const [frozen, setFrozen] = useState<ColumnWidths | null>(null);
  /**
   * Freezes the automatic columns at their widths on screen when the user starts resizing one: the room it takes or
   * gives then comes from the last column (or the table scrolls), never from the columns on its left, so its edge stays
   * under the pointer. They stay frozen after the drag, since letting go must not reflow the table, until the table's
   * width changes or a column is reset. In memory only: the next visit lays the automatic columns out afresh.
   */
  const freeze = () => {
    const row = tableRef.current?.tHead?.rows[0];
    if (!row) return;
    const out: Record<string, number> = {};
    leaves.forEach((c, i) => {
      const cell = row.cells[i];
      if (cell && canResize(c, i, colCount) && widths[c.id] === undefined)
        out[c.id] = cell.getBoundingClientRect().width;
    });
    setFrozen(out);
  };
  useEffect(() => {
    const box = tableRef.current?.parentElement;
    if (!box || typeof ResizeObserver === "undefined") return;
    let boxWidth = box.clientWidth;
    const ro = new ResizeObserver(() => {
      if (box.clientWidth === boxWidth) return;
      boxWidth = box.clientWidth;
      setFrozen(null);
    });
    ro.observe(box);
    return () => ro.disconnect();
  }, []);

  const { movable } = columnOrder;
  const canReorder = movable.length >= 2;
  /** Header to focus once a column moved from the keyboard or the menu has been re-rendered in its new place. */
  const focusAfterMove = useRef<string | null>(null);
  const moveColumn = (id: string, beforeId: string | null, focus: boolean) => {
    const rest = movable.filter((x) => x !== id);
    const at = beforeId === null ? rest.length : rest.indexOf(beforeId);
    if (at < 0) return;
    const label = (x: string) => {
      const c = table.getColumn(x);
      return c ? columnLabel(c) : x;
    };
    columnOrder.move(id, beforeId);
    // The columns' layout changed: widths frozen for a resize no longer fit it.
    setFrozen(null);
    if (focus) focusAfterMove.current = id;
    announce(
      at > 0 ? `${label(id)} moved after ${label(rest[at - 1]!)}` : `${label(id)} moved before ${label(rest[0]!)}`,
    );
  };
  /** Where a step takes a column: the id it goes before (`null`: last), `undefined` when it can't go that way. */
  const stepTarget = (id: string, step: MoveStep): string | null | undefined => {
    const i = movable.indexOf(id);
    if (i < 0) return undefined;
    const last = i === movable.length - 1;
    switch (step) {
      case "left":
        return i > 0 ? movable[i - 1] : undefined;
      case "start":
        return i > 0 ? movable[0] : undefined;
      case "right":
        return last ? undefined : (movable[i + 2] ?? null);
      case "end":
        return last ? undefined : null;
    }
  };
  const stepColumn = (id: string, step: MoveStep, focus: boolean) => {
    const before = stepTarget(id, step);
    if (before !== undefined) moveColumn(id, before, focus);
  };
  const onHeaderPointerDown = useColumnDrag(tableRef, (id, beforeId) => moveColumn(id, beforeId, false));
  /** Focuses a column's header (its sort button, or the header itself when that is focusable) and keeps it in view. */
  const focusHeader = (id: string) => {
    const th = [...(tableRef.current?.tHead?.rows[0]?.cells ?? [])].find((c) => c.dataset.colId === id);
    const target = th?.querySelector<HTMLElement>("[data-col-sort]") ?? (th && th.tabIndex >= 0 ? th : undefined);
    if (!th || !target) return;
    target.focus({ preventScroll: true });
    th.scrollIntoView({ block: "nearest", inline: "nearest" });
  };
  // A moving header is re-inserted by React, which drops its focus: put it back and keep the column in view.
  useLayoutEffect(() => {
    const id = focusAfterMove.current;
    if (id === null) return;
    focusAfterMove.current = null;
    focusHeader(id);
  });

  return (
    <Table ref={tableRef} className={className}>
      <TableHeader className={cn("group/thead", stickyHeader && "sticky top-0 z-10")}>
        {table.getHeaderGroups().map((hg) => (
          <TableRow key={hg.id}>
            {hg.headers.map((h, i) => {
              const meta = h.column.columnDef.meta;
              const sort = h.column.getIsSorted();
              const canSort = h.column.getCanSort();
              const id = h.column.id;
              const name = columnLabel(h.column);
              const isMovable = canReorder && meta?.pin === undefined && movable.includes(id);
              const canStep = (step: MoveStep) => isMovable && stepTarget(id, step) !== undefined;
              const resizable = canResize(h.column, i, colCount);
              const width = widthOf(h.column, i);
              const sized = width !== undefined;
              const fixed = resizable ? frozen?.[h.column.id] : undefined;
              const label = flexRender(h.column.columnDef.header, h.getContext());
              const content = h.isPlaceholder ? null : canSort ? (
                <button
                  type="button"
                  data-col-sort=""
                  aria-keyshortcuts={isMovable ? "Alt+ArrowLeft Alt+ArrowRight Alt+Home Alt+End" : undefined}
                  onClick={h.column.getToggleSortingHandler()}
                  className={cn(
                    "group/sort inline-flex max-w-full items-center gap-1 rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
                    meta?.align === "right" && "flex-row-reverse",
                    sort && "text-foreground",
                  )}
                >
                  {sized ? <span className="min-w-0 truncate">{label}</span> : label}
                  {sort === "asc" ? (
                    <ArrowUp className="size-3" />
                  ) : sort === "desc" ? (
                    <ArrowDown className="size-3" />
                  ) : (
                    <ArrowDown className="size-3 opacity-0 group-hover/sort:opacity-40" />
                  )}
                </button>
              ) : (
                label
              );
              return (
                <ContextMenu key={h.id}>
                  <ContextMenuTrigger asChild>
                    <TableHead
                      // The menu trigger's own `data-slot` would replace the header's.
                      data-slot="table-head"
                      data-col-id={id}
                      data-col-label={name}
                      data-col-movable={isMovable ? "" : undefined}
                      // A header without a sort button is focusable itself when it can be moved from the keyboard.
                      tabIndex={isMovable && !canSort ? 0 : undefined}
                      aria-keyshortcuts={
                        isMovable && !canSort ? "Alt+ArrowLeft Alt+ArrowRight Alt+Home Alt+End" : undefined
                      }
                      onPointerDown={isMovable ? onHeaderPointerDown : undefined}
                      onKeyDown={(e) => {
                        const step = e.altKey && !e.ctrlKey && !e.metaKey ? STEP_KEYS[e.key] : undefined;
                        if (!step) return;
                        // Alt+←/→ is the browser's Back / Forward: never let it through from a header.
                        e.preventDefault();
                        if ((e.target as Element).closest("[role=separator]")) return;
                        if (!isMovable) {
                          announce(meta?.pin ? `${name} column is pinned` : `${name} column can't be moved`);
                        } else if (stepTarget(id, step) === undefined) {
                          announce(
                            step === "left" || step === "start"
                              ? `${name} is already first`
                              : `${name} is already last`,
                          );
                        } else stepColumn(id, step, true);
                      }}
                      // `minWidth`: a full table would otherwise squeeze the sized column, whose content has no width (and
                      // a frozen one: the table scrolls instead).
                      style={
                        sized
                          ? { width, minWidth: width }
                          : fixed !== undefined
                            ? { width: fixed, minWidth: fixed }
                            : h.column.columnDef.size
                              ? { width: h.column.columnDef.size }
                              : undefined
                      }
                      data-sized={sized ? "" : undefined}
                      className={cn(
                        alignClass(meta?.align),
                        resizable && "relative",
                        isMovable &&
                          "select-none outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset",
                        "data-[state=open]:bg-hover data-[state=open]:text-foreground",
                        meta?.headerClassName,
                      )}
                      aria-sort={sort === "asc" ? "ascending" : sort === "desc" ? "descending" : undefined}
                    >
                      {sized ? <div className={sizedContent(meta?.align)}>{content}</div> : content}
                      {resizable && (
                        <ResizeHandle
                          columnId={h.column.id}
                          label={name}
                          fitContent={meta?.align === "right"}
                          width={width}
                          setWidth={setWidth}
                          freeze={freeze}
                          reset={() => {
                            setWidth(h.column.id, null);
                            setFrozen(null);
                          }}
                        />
                      )}
                    </TableHead>
                  </ContextMenuTrigger>
                  <ContextMenuContent
                    className="w-52"
                    // Back to the header the menu was opened on (moved or not): Radix would return focus to the
                    // header cell, which is not focusable when it holds a sort button, and the item's own move runs
                    // while the menu still traps focus.
                    onCloseAutoFocus={(e) => {
                      e.preventDefault();
                      focusHeader(id);
                    }}
                  >
                    <ContextMenuLabel className="truncate">
                      {name}
                      {meta?.pin && <span className="font-normal text-tertiary"> · pinned</span>}
                    </ContextMenuLabel>
                    {isMovable && (
                      <>
                        <ContextMenuItem disabled={!canStep("left")} onSelect={() => stepColumn(id, "left", false)}>
                          Move left <ContextMenuShortcut>{ALT}←</ContextMenuShortcut>
                        </ContextMenuItem>
                        <ContextMenuItem disabled={!canStep("right")} onSelect={() => stepColumn(id, "right", false)}>
                          Move right <ContextMenuShortcut>{ALT}→</ContextMenuShortcut>
                        </ContextMenuItem>
                        <ContextMenuItem disabled={!canStep("start")} onSelect={() => stepColumn(id, "start", false)}>
                          Move to start
                        </ContextMenuItem>
                        <ContextMenuItem disabled={!canStep("end")} onSelect={() => stepColumn(id, "end", false)}>
                          Move to end
                        </ContextMenuItem>
                      </>
                    )}
                    <ContextMenuSeparator />
                    <ContextMenuItem
                      disabled={columnOrder.isDefault}
                      onSelect={() => {
                        columnOrder.reset();
                        setFrozen(null);
                        announce("Column order reset");
                      }}
                    >
                      Reset column order
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              );
            })}
          </TableRow>
        ))}
      </TableHeader>
      <TableBody>
        {loading ? (
          Array.from({ length: skeletonRows }, (_, i) => (
            <TableRow key={i} className="hover:bg-transparent">
              {leaves.map((c) => (
                <TableCell key={c.id} className={alignClass(c.columnDef.meta?.align)}>
                  <Skeleton
                    className={cn(
                      "h-3.5",
                      c.columnDef.meta?.align === "right" && "ml-auto",
                      c.columnDef.meta?.skeleton ?? "w-16",
                    )}
                  />
                </TableCell>
              ))}
            </TableRow>
          ))
        ) : table.getRowModel().rows.length === 0 ? (
          <TableRow className="hover:bg-transparent">
            <TableCell colSpan={colCount} className="h-auto p-0!">
              {empty}
            </TableCell>
          </TableRow>
        ) : (
          table.getRowModel().rows.map((row) => (
            <Fragment key={row.id}>
              <TableRow
                data-state={row.getIsExpanded() ? "selected" : undefined}
                onClick={
                  onRowClick
                    ? (e) => {
                        // Links, buttons and inputs inside the row handle their own clicks.
                        if ((e.target as Element).closest(INTERACTIVE)) return;
                        onRowClick(row.original, e);
                      }
                    : undefined
                }
                className={cn(onRowClick && "cursor-pointer", rowClassName?.(row.original))}
              >
                {row.getVisibleCells().map((cell, i) => {
                  const meta = cell.column.columnDef.meta;
                  const sized = widthOf(cell.column, i) !== undefined;
                  return (
                    <TableCell
                      key={cell.id}
                      data-sized={sized ? "" : undefined}
                      className={cn(alignClass(meta?.align), meta?.className)}
                    >
                      {/* Sizing or resetting a column remounts its cells: resizable columns hold no cell state. */}
                      {sized ? (
                        <div className={sizedContent(meta?.align)}>
                          <Cell ctx={cell.getContext()} />
                        </div>
                      ) : (
                        <Cell ctx={cell.getContext()} />
                      )}
                    </TableCell>
                  );
                })}
              </TableRow>
              {renderExpanded && row.getIsExpanded() && (
                <TableRow className="bg-expand-bg hover:bg-expand-bg">
                  <TableCell colSpan={colCount} className="h-auto whitespace-normal">
                    {renderExpanded(row)}
                  </TableCell>
                </TableRow>
              )}
            </Fragment>
          ))
        )}
      </TableBody>
    </Table>
  );
}

function alignClass(align?: "left" | "right" | "center") {
  return align === "right" ? "text-right" : align === "center" ? "text-center" : undefined;
}

/** Stops row-click navigation when clicking a control inside a row. */
export function stop(e: React.SyntheticEvent) {
  e.stopPropagation();
}
