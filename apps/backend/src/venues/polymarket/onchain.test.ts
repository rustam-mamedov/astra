import { custom, decodeFunctionData, encodeFunctionResult, multicall3Abi, type Abi } from "viem";
import { describe, expect, it } from "vitest";
import type { Address, Hex } from "../types.js";
import { CONTRACTS, MAX_UINT256 } from "./constants.js";
import { CTF_ABI, ERC20_ABI, OnchainClient } from "./onchain.js";

const WALLET: Address = "0xabcdabcdabcdabcdabcdabcdabcdabcdabcdabcd";
const lc = (a: string) => a.toLowerCase();

/** In-memory Polygon: answers Multicall3 `aggregate3` with the ERC-20 / CTF state below and `eth_getCode`. */
interface Chain {
  cash: bigint;
  allowance: Record<string, bigint>;
  operators: Set<string>;
  payoutDenominator: Record<string, bigint>;
  tokens: Record<string, bigint>;
  noCode: Set<string>;
  /** Selector of a sub-call that reverts. */
  revert?: string;
}

function fakeChain(chain: Chain) {
  const log: { method: string; calls: number }[] = [];
  const answer = (target: string, callData: Hex): Hex => {
    if (chain.revert && callData.startsWith(chain.revert)) throw new Error("reverted");
    const abi: Abi = lc(target) === lc(CONTRACTS.pUSD) ? ERC20_ABI : lc(target) === lc(CONTRACTS.ctf) ? CTF_ABI : [];
    const { functionName, args = [] } = decodeFunctionData({ abi, data: callData }) as {
      functionName: string;
      args?: readonly unknown[];
    };
    const [a, b] = args as [string, unknown];
    const result = (() => {
      switch (functionName) {
        case "allowance":
          expect(lc(a)).toBe(lc(WALLET));
          return chain.allowance[lc(b as string)] ?? 0n;
        case "isApprovedForAll":
          expect(lc(a)).toBe(lc(WALLET));
          return chain.operators.has(lc(b as string));
        case "payoutDenominator":
          return chain.payoutDenominator[a] ?? 0n;
        case "balanceOf":
          return abi === ERC20_ABI ? chain.cash : (chain.tokens[String(b)] ?? 0n);
        default:
          throw new Error(`unexpected ${functionName}`);
      }
    })();
    return encodeFunctionResult({ abi, functionName, result } as never);
  };
  const transport = custom({
    async request({ method, params }: { method: string; params: unknown[] }) {
      if (method === "eth_getCode") {
        const [address] = params as [string];
        log.push({ method, calls: 1 });
        return chain.noCode.has(lc(address)) ? "0x" : "0x6080604052";
      }
      if (method === "eth_call") {
        const [{ data }] = params as [{ to: string; data: Hex }];
        const { functionName, args } = decodeFunctionData({ abi: multicall3Abi, data });
        if (functionName !== "aggregate3") throw new Error(`unexpected ${functionName}`);
        const calls = args[0] as readonly {
          target: string;
          allowFailure: boolean;
          callData: Hex;
        }[];
        log.push({ method: "aggregate3", calls: calls.length });
        const results = calls.map((c) => {
          try {
            return { success: true, returnData: answer(c.target, c.callData) };
          } catch {
            if (!c.allowFailure) throw new Error("Multicall3: call failed");
            return { success: false, returnData: "0x" as Hex };
          }
        });
        return encodeFunctionResult({
          abi: multicall3Abi,
          functionName: "aggregate3",
          result: results,
        });
      }
      if (method === "eth_chainId") return "0x89";
      throw new Error(`unexpected RPC ${method}`);
    },
  });
  return { transport, log };
}

const approved = (): Chain => ({
  cash: 25_000_000n,
  allowance: {
    [lc(CONTRACTS.exchange)]: MAX_UINT256,
    [lc(CONTRACTS.negRiskExchange)]: MAX_UINT256,
  },
  operators: new Set(
    [
      CONTRACTS.exchange,
      CONTRACTS.negRiskExchange,
      CONTRACTS.ctfCollateralAdapter,
      CONTRACTS.negRiskCtfCollateralAdapter,
    ].map(lc),
  ),
  payoutDenominator: {},
  tokens: {},
  noCode: new Set(),
});

describe("OnchainClient", () => {
  it("reads cash and approvals in one multicall (ok)", async () => {
    const { transport, log } = fakeChain(approved());
    const r = await new OnchainClient({ transport }).balancesAndApprovals(WALLET);
    expect(r).toEqual({
      cash: 25_000_000n,
      approvals: {
        collateral: { exchange: MAX_UINT256, negRiskExchange: MAX_UINT256 },
        ctf: { exchange: true, negRiskExchange: true, ctfAdapter: true, negRiskAdapter: true },
        ok: true,
      },
    });
    expect(log).toEqual([{ method: "aggregate3", calls: 7 }]);
  });

  it("is not ok without an allowance or an operator approval", async () => {
    const noAllowance = approved();
    noAllowance.allowance[lc(CONTRACTS.negRiskExchange)] = 0n;
    const a = await new OnchainClient({ transport: fakeChain(noAllowance).transport }).approvals(WALLET);
    expect(a).toMatchObject({
      collateral: { exchange: MAX_UINT256, negRiskExchange: 0n },
      ok: false,
    });

    const noOperator = approved();
    noOperator.operators.delete(lc(CONTRACTS.negRiskCtfCollateralAdapter));
    const b = await new OnchainClient({ transport: fakeChain(noOperator).transport }).approvals(WALLET);
    expect(b).toMatchObject({ ctf: { negRiskAdapter: false, ctfAdapter: true }, ok: false });
  });

  it("counts a spent-down allowance as approved unless minAllowance demands more", async () => {
    const partial = approved();
    partial.allowance[lc(CONTRACTS.exchange)] = 5_000_000n;
    const { transport } = fakeChain(partial);
    expect((await new OnchainClient({ transport }).approvals(WALLET)).ok).toBe(true);
    expect((await new OnchainClient({ transport, minAllowance: 10_000_000n }).approvals(WALLET)).ok).toBe(false);
    // minAllowance below 1 is clamped: a zero allowance is never ok
    partial.allowance[lc(CONTRACTS.exchange)] = 0n;
    expect((await new OnchainClient({ transport, minAllowance: 0n }).approvals(WALLET)).ok).toBe(false);
  });

  it("reads the pUSD balance", async () => {
    expect(await new OnchainClient({ transport: fakeChain(approved()).transport }).pusdBalance(WALLET)).toBe(
      25_000_000n,
    );
  });

  it("getCode is null for an address without code", async () => {
    const chain = approved();
    chain.noCode.add(lc(CONTRACTS.depositWalletBeacon));
    const client = new OnchainClient({ transport: fakeChain(chain).transport });
    expect(await client.getCode(CONTRACTS.depositWalletBeacon)).toBeNull();
    expect(await client.getCode(CONTRACTS.ctf)).toMatch(/^0x/);
  });

  it("reads payoutDenominator per condition (0 = unresolved), deduplicated", async () => {
    const resolved: Hex = "0xf4d60c8f2487ea89b6ce70ad2b40829f168d7c47b344f9c6f95d7984d69202b5";
    const open: Hex = "0xa467b14d51f01b957109d9cbb1d6c124fab2a089d52ed8f471d23c2812e743b7";
    const chain = approved();
    chain.payoutDenominator[resolved] = 1n;
    const { transport, log } = fakeChain(chain);
    const client = new OnchainClient({ transport });
    const r = await client.payoutDenominators([resolved, open, resolved]);
    expect(r).toEqual(
      new Map([
        [resolved, 1n],
        [open, 0n],
      ]),
    );
    expect(log).toEqual([{ method: "aggregate3", calls: 2 }]);
    expect(await client.payoutDenominators([])).toEqual(new Map());
    expect(log).toHaveLength(1);
  });

  it("reads outcome-token balances by uint256 id", async () => {
    const id = "32338220190071351435772801779725302244575775216413325951443816017994629993401";
    const chain = approved();
    chain.tokens[id] = 1_000_250_000n;
    const r = await new OnchainClient({ transport: fakeChain(chain).transport }).tokenBalances(WALLET, [id, "1"]);
    expect(r).toEqual(
      new Map([
        [id, 1_000_250_000n],
        ["1", 0n],
      ]),
    );
  });

  it("throws when a sub-call reverts (no partial results)", async () => {
    const chain = approved();
    chain.revert = "0xdd62ed3e"; // allowance(address,address)
    await expect(new OnchainClient({ transport: fakeChain(chain).transport }).approvals(WALLET)).rejects.toThrow();
  });

  it("needs at least one RPC URL", () => {
    expect(() => new OnchainClient({ rpcUrls: [] })).toThrow(/POLYGON_RPC_URLS/);
    expect(new OnchainClient({ rpcUrls: ["https://rpc.invalid", "https://rpc2.invalid"] }).client.chain?.id).toBe(137);
  });
});
