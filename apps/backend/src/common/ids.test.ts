import { UUID } from "uuidv7";
import { describe, expect, it } from "vitest";
import { newId, UUID_RE, UuidV7 } from "./ids.js";

/** The `uuidv7` package's reading of an id: its version, variant and timestamp. */
const parse = (id: string) => {
  const u = UUID.parse(id);
  const b = u.bytes;
  return { version: u.getVersion(), variant: u.getVariant(), ts: b.slice(0, 6).reduce((t, x) => t * 256 + x, 0) };
};

describe("newId (UUIDv7)", () => {
  it("is a canonical UUIDv7 of the current millisecond", () => {
    const t0 = Date.now();
    const id = newId();
    const t1 = Date.now();
    expect(id).toMatch(UUID_RE);
    expect(id).toBe(id.toLowerCase());
    const p = parse(id);
    expect(p.version).toBe(7);
    expect(p.variant).toBe("VAR_10");
    expect(p.ts).toBeGreaterThanOrEqual(t0);
    expect(p.ts).toBeLessThanOrEqual(t1);
  });

  it("increases strictly within a millisecond and across the random-word refills", () => {
    const g = new UuidV7();
    const ids = Array.from({ length: 5000 }, (_, i) => g.next(1_790_000_000_000 + Math.floor(i / 1000)));
    for (let i = 1; i < ids.length; i++) expect(ids[i]! > ids[i - 1]!).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect(parse(ids[0]!).ts).toBe(1_790_000_000_000);
    expect(parse(ids.at(-1)!).ts).toBe(1_790_000_000_004);
  });

  it("keeps increasing when the clock steps back a little, starts over after a large step back", () => {
    const g = new UuidV7();
    const a = g.next(1_790_000_005_000);
    const b = g.next(1_790_000_000_000);
    expect(b > a).toBe(true);
    expect(parse(b).ts).toBe(1_790_000_005_000);
    const c = g.next(1_789_999_990_000);
    expect(parse(c).ts).toBe(1_789_999_990_000);
  });

  it("moves to the next millisecond when the 42-bit counter overflows, still increasing", () => {
    const g = new UuidV7();
    const a = g.next(1_790_000_000_000);
    (g as unknown as { counter: number }).counter = 2 ** 42 - 1;
    const b = g.next(1_790_000_000_000);
    expect(b > a).toBe(true);
    expect(parse(b).ts).toBe(1_790_000_000_001);
    const c = g.next(1_790_000_000_000);
    expect(c > b).toBe(true);
    expect(parse(c).ts).toBe(1_790_000_000_001);
  });

  it("encodes the whole 48-bit timestamp", () => {
    const g = new UuidV7();
    for (const ts of [0, 1, 0xffff, 0x10000, 2 ** 32 - 1, 2 ** 32, 2 ** 48 - 1]) expect(parse(g.next(ts)).ts).toBe(ts);
  });
});
