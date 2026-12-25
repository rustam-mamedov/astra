import { expect, it } from "vitest";
import { spawnWorker } from "./worker.js";

it("runs a TypeScript worker entry from sources (workspace imports, bigint messages)", async () => {
  const w = spawnWorker(new URL("./__fixtures__/x.ts", import.meta.url).href, "echo-worker");
  const m = await new Promise((resolve, reject) => {
    w.once("message", resolve);
    w.once("error", reject);
  });
  expect(m).toEqual({ one: 1_000_000n, id: 36 });
  await w.terminate();
});
