import { describe, expect, it } from "vitest";
import type { ConnectionStepName } from "../types.js";
import { SIM_NO_WALLET, SimAccounts } from "./accounts.js";

const WALLET = "0x1111111111111111111111111111111111111111";
const run = async (sim: SimAccounts, privateKey: string, relayerApiKey = "rk") => {
  const steps: string[] = [];
  const out = await sim.verifyAccount(
    { walletAddress: WALLET, privateKey, relayerApiKey },
    (s: ConnectionStepName, st) => steps.push(`${s}:${st}`),
  );
  return { out, steps };
};

describe("SimAccounts", () => {
  it("passes a real key with its real signer and the initial cash", async () => {
    const sim = new SimAccounts({ initialCash: 1_000_000_000n });
    const { out, steps } = await run(sim, `0x${"4c".repeat(32)}`);
    expect(out).toMatchObject({ ok: true, account: { cash: 1_000_000_000n, positionsValue: 0n, approvalsOk: true } });
    expect(steps.filter((s) => s.endsWith(":ok"))).toHaveLength(5);
  });

  it("implements the bad / nowallet / noapprove prefixes", async () => {
    const sim = new SimAccounts({ initialCash: 1n, approvalsDelayMs: 1 });
    expect((await run(sim, "bad-key")).out).toEqual({ ok: false, failedStep: "signer", error: "Invalid private key" });
    expect((await run(sim, `0x${"4c".repeat(32)}`, "bad-relayer")).out).toMatchObject({
      ok: false,
      failedStep: "signer",
    });
    expect((await run(sim, "nowallet-1")).out).toEqual({ ok: false, failedStep: "wallet", error: SIM_NO_WALLET });
    const na = await run(sim, "noapprove-1");
    expect(na.out).toMatchObject({ ok: true, account: { approvalsOk: false } });
    expect(na.steps.at(-1)).toBe("approvals:warning");
    if (!na.out.ok) throw new Error("unreachable");
    const h = sim.open("acc", { ...na.out.account, privateKey: "0x00", relayerApiKey: "rk" }, { approvalsOk: false });
    expect((await sim.approvals(h)).ok).toBe(false);
    await sim.setupApprovals(h);
    expect((await sim.approvals(h)).ok).toBe(true);
    expect(await sim.balances(h)).toEqual({ cash: 1n });
  });
});
