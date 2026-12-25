import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { actionOptions } from "./mutations";

/** What the mutation cache still holds one second after the form that ran the action was closed. */
async function rememberedAfterClose(secret: boolean): Promise<string> {
  const client = new QueryClient();
  const observer = new MutationObserver(
    client,
    actionOptions(client, { secret, fn: (vars: { privateKey: string }) => Promise.resolve({ echo: vars.privateKey }) }),
  );
  const close = observer.subscribe(() => {});
  await observer.mutate({ privateKey: "0xsecret" });
  close();
  await vi.advanceTimersByTimeAsync(1_000);
  const remembered = client
    .getMutationCache()
    .getAll()
    .map((m) => m.state);
  client.clear();
  return JSON.stringify(remembered);
}

describe("actions that carry a secret", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("leave neither their variables nor their result in the mutation cache", async () => {
    expect(await rememberedAfterClose(true)).toBe("[]");
  });

  it("differ from ordinary actions, whose variables stay for a while", async () => {
    expect(await rememberedAfterClose(false)).toContain("0xsecret");
  });
});
