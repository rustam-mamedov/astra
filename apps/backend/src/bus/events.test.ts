import type { Redis } from "ioredis";
import { describe, expect, it } from "vitest";
import { EventPublisher } from "./events.js";
import { KEYS } from "./keys.js";

/** A `multi()` that records its commands; `exec` records the transaction. */
function fakeRedis() {
  const txs: unknown[][][] = [];
  const redis = {
    multi() {
      const cmds: unknown[][] = [];
      const tx = {
        hset: (...a: unknown[]) => (cmds.push(["hset", ...a]), tx),
        publish: (...a: unknown[]) => (cmds.push(["publish", ...a]), tx),
        exec: async () => (txs.push(cmds), []),
      };
      return tx;
    },
  };
  return { redis: redis as unknown as Redis, txs };
}

const published = (txs: unknown[][][]) =>
  txs
    .flat()
    .filter((c) => c[0] === "publish")
    .map((c) => JSON.parse(c[2] as string) as { channel: string; seq: { n: number }; event: { type: string } });

describe("EventPublisher.publishMany", () => {
  it("one MULTI: the same messages and seq as publishing one by one", async () => {
    const one = fakeRedis();
    const many = fakeRedis();
    const a = new EventPublisher(one.redis, "e1");
    const b = new EventPublisher(many.redis, "e1");
    const items = [
      ["bot:1", { type: "orders" }],
      ["bot:1", { type: "positions" }],
      ["bot:2", { type: "orders" }],
      ["system", { type: "system" }],
      ["bot:1", { type: "equity" }],
    ] as const;
    for (const [ch, ev] of items) await a.publish(ch, ev as never);
    const out = await b.publishMany(items as never);
    expect(many.txs).toHaveLength(1);
    expect(published(many.txs)).toEqual(published(one.txs));
    expect(out.map((m) => m.seq.n)).toEqual(published(one.txs).map((m) => m.seq.n));
    // The last n of every non-snapshot channel, set in the same transaction.
    const hset = many.txs[0]!.filter((c) => c[0] === "hset");
    const seqs = Object.fromEntries(
      one.txs
        .flat()
        .filter((c) => c[0] === "hset")
        .map((c) => [c[2], c[3]]),
    );
    expect(hset).toEqual([["hset", KEYS.seq("e1"), seqs]]);
    // The counters go on from there.
    expect((await b.publish("bot:1", { type: "orders" } as never)).seq.n).toBe(
      (await a.publish("bot:1", { type: "orders" } as never)).seq.n,
    );
  });
});
