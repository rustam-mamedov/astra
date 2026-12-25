import { describe, expect, it } from "vitest";
import { levelKey } from "./book-model.js";
import { OpenOrders } from "./open-orders.js";

const o = (id: string, tokenId: string, side: "BUY" | "SELL", price: bigint) => ({ id, tokenId, side, price });

describe("OpenOrders", () => {
  it("indexes by level and by token, iterates in insertion order", () => {
    const s = new OpenOrders<ReturnType<typeof o>>();
    const a = o("a", "t1", "BUY", 5n);
    const b = o("b", "t1", "SELL", 6n);
    const c = o("c", "t2", "BUY", 5n);
    const d = o("d", "t1", "BUY", 5n);
    for (const x of [a, b, c, d, a]) s.add(x);
    expect(s.size).toBe(4);
    expect([...s].map((x) => x.id)).toEqual(["a", "b", "c", "d"]);
    expect([...s.atLevel(levelKey("t1", "BUY", 5n))].map((x) => x.id)).toEqual(["a", "d"]);
    expect([...s.ofToken("t1")].map((x) => x.id)).toEqual(["a", "b", "d"]);
    expect([...s.atLevel(levelKey("t9", "BUY", 5n))]).toEqual([]);
  });

  it("delete drops the order from every index", () => {
    const s = new OpenOrders<ReturnType<typeof o>>();
    const a = o("a", "t1", "BUY", 5n);
    s.add(a);
    expect(s.delete(a)).toBe(true);
    expect(s.delete(a)).toBe(false);
    expect(s.has(a)).toBe(false);
    expect([...s.ofToken("t1")]).toEqual([]);
    expect([...s.atLevel(levelKey("t1", "BUY", 5n))]).toEqual([]);
  });
});
