import type { Market } from "@astra/shared";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/lib/query";

const list = vi.fn<(q?: { ids?: string[] }) => Promise<Market[]>>();
vi.mock("@/api", () => ({ api: { markets: { list: (q?: { ids?: string[] }) => list(q) } } }));

const { fetchMissingMarkets } = await import("./queries");

const market = (id: string): Market => ({
  id,
  title: `Market ${id}`,
  category: "Crypto",
  outcomes: ["Up", "Down"],
  prices: {},
  endDate: "2026-09-30T12:00:00.000Z",
  status: "open",
  tickSize: "0.01",
  minOrderSize: "5",
});

const settle = () => new Promise((r) => setTimeout(r, 5));

/* A series adds a market every window; the list is loaded once, so a new window's market is fetched by id. */
describe("fetchMissingMarkets", () => {
  afterEach(() => list.mockReset());

  it("fetches the ids of one tick in one request and merges them into the list", async () => {
    const client = new QueryClient();
    client.setQueryData<Market[]>(qk.markets, [market("a")]);
    list.mockImplementation(async (q) => (q?.ids ?? []).filter((id) => id !== "gone").map(market));
    fetchMissingMarkets(client, ["b", "gone"]);
    fetchMissingMarkets(client, ["c", "b"]);
    await settle();
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.mock.calls[0]![0]!.ids).toEqual(["b", "gone", "c"]);
    expect(client.getQueryData<Market[]>(qk.markets)!.map((m) => m.id)).toEqual(["a", "b", "c"]);
  });

  it("does not ask again for an id the api does not know", async () => {
    const client = new QueryClient();
    client.setQueryData<Market[]>(qk.markets, []);
    list.mockResolvedValue([]);
    fetchMissingMarkets(client, ["gone"]);
    await settle();
    fetchMissingMarkets(client, ["gone"]);
    await settle();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("asks again after a failed request", async () => {
    const client = new QueryClient();
    client.setQueryData<Market[]>(qk.markets, []);
    list.mockRejectedValueOnce(new Error("offline")).mockResolvedValue([market("x")]);
    fetchMissingMarkets(client, ["x"]);
    await settle();
    fetchMissingMarkets(client, ["x"]);
    await settle();
    expect(list).toHaveBeenCalledTimes(2);
    expect(client.getQueryData<Market[]>(qk.markets)!.map((m) => m.id)).toEqual(["x"]);
  });

  it("splits a long id list into bounded requests", async () => {
    const client = new QueryClient();
    client.setQueryData<Market[]>(qk.markets, []);
    list.mockResolvedValue([]);
    fetchMissingMarkets(
      client,
      Array.from({ length: 120 }, (_, i) => `m${i}`),
    );
    await settle();
    expect(list.mock.calls.map((c) => c[0]!.ids!.length)).toEqual([50, 50, 20]);
  });
});
