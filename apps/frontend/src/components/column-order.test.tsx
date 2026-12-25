import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyMove, mergeOrder, moveBefore, parseOrder } from "./column-order";
import { DataTable, type ColumnDef } from "./data-table";

/* The column order the user set survives a reload; pinned columns stay first / last. */

interface Row {
  id: string;
  name: string;
  pnl: string;
  nested: { trades: number };
}

const COLUMNS: ColumnDef<Row>[] = [
  { id: "select", header: "Select", enableSorting: false, cell: () => "[ ]", meta: { pin: "start" } },
  { id: "name", header: "Name", accessorKey: "name", cell: ({ row }) => `<${row.original.name}>` },
  { id: "pnl", header: "PnL", accessorKey: "pnl", meta: { align: "right" }, cell: () => "$" },
  { header: "Trades", accessorKey: "nested.trades", cell: () => "#" },
  { id: "actions", header: "Actions", enableSorting: false, cell: () => "…", meta: { pin: "end" } },
];
const DATA: Row[] = [
  { id: "1", name: "Beta", pnl: "-5", nested: { trades: 3 } },
  { id: "2", name: "Alpha", pnl: "12.5", nested: { trades: 9 } },
];

function render(stored: string | undefined, columns = COLUMNS) {
  const store = new Map<string, string>();
  if (stored !== undefined) store.set("astra.order.v1.t", stored);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  return renderToStaticMarkup(<DataTable columns={columns} data={DATA} getRowId={(r) => r.id} storageKey="t" />);
}

/** Column ids of the header, in order. */
const headerIds = (html: string) => [...html.matchAll(/<th[^>]*data-col-id="([^"]+)"/g)].map((m) => m[1]);
/** Ids of the headers that can be dragged. */
const movableIds = (html: string) =>
  [...html.matchAll(/<th[^>]*data-col-id="([^"]+)"[^>]*data-col-movable=""/g)].map((m) => m[1]);
/** Cell texts of the first body row. */
function firstRow(html: string) {
  const tr = /<tbody[^>]*>\s*<tr[^>]*>(.*?)<\/tr>/.exec(html)![1]!;
  return [...tr.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((m) => m[1]!.replace(/<[^>]*>/g, ""));
}

afterEach(() => vi.unstubAllGlobals());

describe("column order", () => {
  it("parses a stored order defensively", () => {
    expect(parseOrder(null)).toBeUndefined();
    expect(parseOrder("not json")).toBeUndefined();
    expect(parseOrder('{"a":1}')).toBeUndefined();
    expect(parseOrder('["a",1]')).toBeUndefined();
    expect(parseOrder(JSON.stringify(Array.from({ length: 65 }, (_, i) => `c${i}`)))).toBeUndefined();
    expect(parseOrder("[]")).toEqual([]);
    expect(parseOrder('["b","a","b"]')).toEqual(["b", "a"]);
  });

  it("merges a stored order with the columns on screen", () => {
    const pinned = new Set(["select", "actions"]);
    expect(mergeOrder(undefined, ["a", "b", "c"], pinned)).toEqual(["a", "b", "c"]);
    // Pinned ids in a (tampered) stored value are dropped; absent ids keep their place.
    expect(mergeOrder(["select", "c", "gone", "a", "b", "actions"], ["a", "b", "c"], pinned)).toEqual([
      "c",
      "gone",
      "a",
      "b",
    ]);
    // A new column goes right after its default predecessor; a run of new ones keeps its order.
    expect(mergeOrder(["c", "a"], ["a", "b", "c", "d", "e"], pinned)).toEqual(["c", "d", "e", "a", "b"]);
    // No predecessor placed → at the start.
    expect(mergeOrder(["c"], ["x", "y", "c"], pinned)).toEqual(["x", "y", "c"]);
  });

  it("moves a column before another one, keeping the rest in place", () => {
    expect(moveBefore(["a", "b", "c", "d"], "d", "b")).toEqual(["a", "d", "b", "c"]);
    expect(moveBefore(["a", "b", "c", "d"], "a", "d")).toEqual(["b", "c", "a", "d"]);
    expect(moveBefore(["a", "b", "c", "d"], "b", null)).toEqual(["a", "c", "d", "b"]);
    expect(moveBefore(["a", "b"], "a", "a")).toEqual(["a", "b"]);
  });

  it("moves among the columns on screen; absent ones keep their places", () => {
    const present = new Set(["a", "b", "c"]);
    // `gone` (stored, not shown) stays right after `b`, and `a` goes after the last column on screen.
    expect(applyMove(["a", "b", "gone", "c", "late"], present, "a", null)).toEqual(["b", "gone", "c", "a", "late"]);
    expect(applyMove(["a", "b", "gone", "c"], present, "c", "b")).toEqual(["a", "c", "b", "gone"]);
    // No change, or a column that isn't on screen: nothing to store.
    expect(applyMove(["a", "b", "c", "gone"], present, "c", null)).toBeUndefined();
    expect(applyMove(["a", "b", "c"], present, "a", "b")).toBeUndefined();
    expect(applyMove(["a", "b", "gone", "c"], present, "gone", "a")).toBeUndefined();
    expect(applyMove(["a", "b", "gone", "c"], present, "a", "gone")).toBeUndefined();
  });

  it("renders the default order with nothing stored", () => {
    const html = render(undefined);
    expect(headerIds(html)).toEqual(["select", "name", "pnl", "nested_trades", "actions"]);
    expect(movableIds(html)).toEqual(["name", "pnl", "nested_trades"]);
  });

  it("renders the stored order in the header and the cells; pinned columns stay first / last", () => {
    const html = render('["actions","nested_trades","select","name","pnl"]');
    expect(headerIds(html)).toEqual(["select", "nested_trades", "name", "pnl", "actions"]);
    expect(firstRow(html)).toEqual(["[ ]", "#", "&lt;Beta&gt;", "$", "…"]);
  });

  it("keeps the place of a stored column that is not shown and inserts a column with no stored place", () => {
    const withoutPnl = COLUMNS.filter((c) => c.id !== "pnl");
    expect(headerIds(render('["pnl","nested_trades","name"]', withoutPnl))).toEqual([
      "select",
      "nested_trades",
      "name",
      "actions",
    ]);
    // `pnl` was never stored: after `name`, its default predecessor.
    expect(headerIds(render('["nested_trades","name"]'))).toEqual([
      "select",
      "nested_trades",
      "name",
      "pnl",
      "actions",
    ]);
  });

  it("falls back to the default order on a malformed or unreadable store", () => {
    expect(headerIds(render("{"))).toEqual(["select", "name", "pnl", "nested_trades", "actions"]);
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
    });
    const html = renderToStaticMarkup(<DataTable columns={COLUMNS} data={DATA} storageKey="t" />);
    expect(headerIds(html)).toEqual(["select", "name", "pnl", "nested_trades", "actions"]);
  });

  it("has nothing to drag with fewer than two movable columns", () => {
    const html = render(
      undefined,
      COLUMNS.filter((c) => c.id === "select" || c.id === "name" || c.id === "actions"),
    );
    expect(movableIds(html)).toEqual([]);
  });
});
