import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DataTable, type ColumnDef } from "./data-table";
import { effectiveSorting, parseSorting, sortableColumnIds } from "./table-sorting";

/* The sort the user picked survives a reload; until then, the table's default. */

interface Row {
  id: string;
  name: string;
  pnl: string;
  nested: { trades: number };
}

const COLUMNS: ColumnDef<Row>[] = [
  { id: "name", header: "Name", accessorKey: "name", cell: ({ row }) => `<${row.original.name}>` },
  { id: "pnl", header: "PnL", accessorKey: "pnl", meta: { align: "right" }, cell: () => "$" },
  { header: "Trades", accessorKey: "nested.trades", cell: () => "#" },
  { id: "actions", header: "Actions", enableSorting: false, cell: () => "…" },
];
const DATA: Row[] = [
  { id: "1", name: "Beta", pnl: "-5", nested: { trades: 3 } },
  { id: "2", name: "Alpha", pnl: "12.5", nested: { trades: 9 } },
  { id: "3", name: "Gamma", pnl: "0.4", nested: { trades: 1 } },
];
const DEFAULT = [{ id: "name", desc: false }];

function render(stored: string | undefined, columns = COLUMNS) {
  const store = new Map<string, string>();
  if (stored !== undefined) store.set("astra.sort.v1.t", stored);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  return renderToStaticMarkup(
    <DataTable columns={columns} data={DATA} getRowId={(r) => r.id} storageKey="t" initialSorting={DEFAULT} />,
  );
}

const order = (html: string) => [...html.matchAll(/&lt;(\w+)&gt;/g)].map((m) => m[1]);
/** [aria-sort, header text] of the sorted column. */
function sortedHeader(html: string) {
  const th = /<th[^>]*aria-sort="(\w+)"[^>]*>(.*?)<\/th>/.exec(html);
  return th && [th[1], th[2]!.replace(/<[^>]*>/g, "")];
}

afterEach(() => vi.unstubAllGlobals());

describe("table sorting", () => {
  it("parses a stored sort defensively", () => {
    expect(parseSorting(null)).toBeUndefined();
    expect(parseSorting("not json")).toBeUndefined();
    expect(parseSorting('{"id":"pnl"}')).toBeUndefined();
    expect(parseSorting('[{"id":"pnl","desc":"yes"}]')).toBeUndefined();
    expect(
      parseSorting(JSON.stringify(Array.from({ length: 9 }, (_, i) => ({ id: `c${i}`, desc: true })))),
    ).toBeUndefined();
    expect(parseSorting("[]")).toEqual([]);
    expect(
      parseSorting('[{"id":"pnl","desc":true,"x":1},{"id":"pnl","desc":false},{"id":"name","desc":false}]'),
    ).toEqual([
      { id: "pnl", desc: true },
      { id: "name", desc: false },
    ]);
  });

  it("knows the sortable columns by TanStack's ids", () => {
    expect([...sortableColumnIds(COLUMNS)]).toEqual(["name", "pnl", "nested_trades"]);
    expect([...sortableColumnIds<Row>([{ id: "g", header: "G", columns: COLUMNS.slice(0, 1) }])]).toEqual(["name"]);
    // A display column (no accessor) can't sort, like TanStack's `getCanSort`.
    expect([...sortableColumnIds<Row>([{ id: "x", header: "X", cell: () => "" }])]).toEqual([]);
  });

  it("picks the sort on screen from the stored one and the default", () => {
    const ids = new Set(["name", "pnl"]);
    const pnl = [{ id: "pnl", desc: true }];
    expect(effectiveSorting(undefined, ids, DEFAULT)).toEqual(DEFAULT);
    expect(effectiveSorting(pnl, ids, DEFAULT)).toEqual(pnl);
    expect(effectiveSorting([], ids, DEFAULT)).toEqual(DEFAULT);
    expect(effectiveSorting([{ id: "gone", desc: true }], ids, DEFAULT)).toEqual(DEFAULT);
    expect(effectiveSorting([{ id: "gone", desc: true }, ...pnl], ids, DEFAULT)).toEqual(pnl);
    expect(effectiveSorting([{ id: "gone", desc: true }], ids, [{ id: "gone", desc: false }])).toEqual([]);
  });

  it("uses the default sort when nothing is stored", () => {
    const html = render(undefined);
    expect(order(html)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(sortedHeader(html)).toEqual(["ascending", "Name"]);
  });

  it("applies the stored sort", () => {
    const html = render('[{"id":"pnl","desc":true}]');
    // Dec strings compared as numbers, not text.
    expect(order(html)).toEqual(["Alpha", "Gamma", "Beta"]);
    expect(sortedHeader(html)).toEqual(["descending", "PnL"]);
    expect(order(render('[{"id":"nested_trades","desc":false}]'))).toEqual(["Gamma", "Beta", "Alpha"]);
  });

  it("treats an empty stored sort as none: the default", () => {
    const html = render("[]");
    expect(order(html)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(sortedHeader(html)).toEqual(["ascending", "Name"]);
  });

  it("falls back to the default while the stored column is absent or not sortable", () => {
    expect(order(render('[{"id":"winRate","desc":true}]'))).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(order(render('[{"id":"actions","desc":true}]'))).toEqual(["Alpha", "Beta", "Gamma"]);
    // Absent entries of a multi-sort are skipped, the rest applies.
    expect(order(render('[{"id":"winRate","desc":true},{"id":"pnl","desc":false}]'))).toEqual([
      "Beta",
      "Gamma",
      "Alpha",
    ]);
    // A hidden column with the stored sort: the default, and the sort is back with the column.
    const without = COLUMNS.filter((c) => c.id !== "pnl");
    expect(order(render('[{"id":"pnl","desc":true}]', without))).toEqual(["Alpha", "Beta", "Gamma"]);
  });

  it("uses the default with a malformed or blocked store", () => {
    expect(order(render("{oops"))).toEqual(["Alpha", "Beta", "Gamma"]);
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
    });
    const html = renderToStaticMarkup(
      <DataTable columns={COLUMNS} data={DATA} storageKey="t" initialSorting={DEFAULT} />,
    );
    expect(order(html)).toEqual(["Alpha", "Beta", "Gamma"]);
  });
});
