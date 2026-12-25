import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_COLUMN_WIDTH, MIN_COLUMN_WIDTH, clampWidth, parseWidths } from "./column-widths";
import { DataTable, type ColumnDef } from "./data-table";

/* Columns the user resized keep that width; the rest stay automatic. */

interface Row {
  id: string;
  name: string;
  mode: string;
  equity: string;
}

const COLUMNS: ColumnDef<Row>[] = [
  { id: "pick", header: "", size: 36, cell: () => "·" },
  { id: "name", header: "Name", accessorKey: "name", cell: ({ row }) => row.original.name },
  { id: "mode", header: "Mode", accessorKey: "mode", cell: ({ row }) => row.original.mode },
  { id: "equity", header: "Equity", accessorKey: "equity", meta: { align: "right" }, cell: () => "$2,763.71" },
  { id: "actions", header: "Actions", enableSorting: false, cell: () => "…" },
];
const DATA: Row[] = [{ id: "1", name: "BTC momentum B $100 · ew300 mm0.1 ≤0.80", mode: "paper", equity: "2763.71" }];

function render(stored: Record<string, unknown> | undefined) {
  const store = new Map<string, string>();
  if (stored) store.set("astra.columns.v1.t", JSON.stringify(stored));
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  return renderToStaticMarkup(<DataTable columns={COLUMNS} data={DATA} getRowId={(r) => r.id} storageKey="t" />);
}

afterEach(() => vi.unstubAllGlobals());

describe("column widths", () => {
  it("parses stored widths defensively", () => {
    expect(parseWidths(null)).toEqual({});
    expect(parseWidths("not json")).toEqual({});
    expect(parseWidths("[1,2]")).toEqual({});
    expect(parseWidths('{"a":200.4,"b":"wide","c":5,"d":99999,"e":null}')).toEqual({
      a: 200,
      c: MIN_COLUMN_WIDTH,
      d: MAX_COLUMN_WIDTH,
    });
    expect(clampWidth(Number.NEGATIVE_INFINITY)).toBe(MIN_COLUMN_WIDTH);
  });

  it("renders automatic widths and a handle on every resizable column", () => {
    const html = render(undefined);
    expect(html).not.toContain("data-sized");
    // Not the fixed-size first column, not the last one (it takes the remaining width).
    expect(html.match(/role="separator"/g)).toHaveLength(3);
    expect(html).toContain('aria-label="Resize Name column"');
    expect(html).toContain('aria-label="Resize Mode column"');
    // (The header menu's trigger adds `-webkit-touch-callout` to every header's style.)
    expect(html).toContain(';width:36px"');
    // TanStack's default size (150) is not a width: only explicit sizes are.
    expect(html.match(/[";]width:/g)).toHaveLength(1);
  });

  it("applies stored widths to resizable columns only", () => {
    const html = render({ name: 320, actions: 200, pick: 90 });
    const sized = html.match(/<t[hd][^>]*data-sized=""[^>]*>/g) ?? [];
    expect(sized).toHaveLength(2); // the Name header and its cell
    expect(sized[0]).toContain("width:320px");
    // The cell's content is wrapped so it never widens the column, and fills it.
    expect(html).toContain('<div class="w-0 min-w-full overflow-hidden text-ellipsis">BTC momentum');
    expect(html).toContain('aria-valuenow="320"');
    expect(html).toContain(';width:36px"');
    expect(html).not.toContain("width:200px");
    expect(html).not.toContain("width:90px");
  });

  it("ignores a stored width once its column is the last one", () => {
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify({ mode: 200 }) });
    const html = renderToStaticMarkup(
      <DataTable columns={COLUMNS.slice(0, 3)} data={DATA} getRowId={(r) => r.id} storageKey="t" />,
    );
    expect(html).not.toContain("data-sized");
    expect(html).not.toContain("width:200px");
    expect(html.match(/role="separator"/g)).toHaveLength(1);
  });

  it("never cuts the numbers of a sized right-aligned column", () => {
    const html = render({ equity: 60 });
    expect(html).toContain("width:60px");
    // Its content keeps its width: a wider value widens the column instead of being clipped.
    expect(html).toContain('<div class="min-w-full">$2,763.71</div>');
  });

  it("works without storage", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
    });
    const html = renderToStaticMarkup(<DataTable columns={COLUMNS} data={DATA} storageKey="t" />);
    expect(html).not.toContain("data-sized");
  });
});
