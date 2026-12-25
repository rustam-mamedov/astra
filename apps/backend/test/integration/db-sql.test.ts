import { afterAll, describe, expect, inject, it } from "vitest";
import { createDb } from "../../src/db/client.js";
import { createSql } from "../../src/db/sql.js";

/** The paper worker's drizzle-free client reads and writes the same wire formats as `createDb`'s. */
describe("createSql", () => {
  const h = createDb({ DATABASE_URL: inject("databaseUrl"), DATABASE_POOL_MAX: 1 });
  const bare = createSql({ DATABASE_URL: inject("databaseUrl"), DATABASE_POOL_MAX: 1 });
  afterAll(async () => {
    await h.close();
    await bare.end({ timeout: 5 });
  });

  it("parses and serializes like the drizzle-wrapped client (timestamps and json as text, int8 as bigint)", async () => {
    const q = (s: typeof bare) =>
      s`select ${"2026-09-28T12:00:00.000Z"}::timestamptz as ts, now()::date as d, '1 day'::interval as i, ${'{"a":1}'}::jsonb as j, 9007199254740993::int8 as n`;
    const [a] = await q(h.sql);
    const [b] = await q(bare);
    expect(b).toEqual(a);
    expect(typeof b!.ts).toBe("string");
    expect(typeof b!.n).toBe("bigint");
  });
});
