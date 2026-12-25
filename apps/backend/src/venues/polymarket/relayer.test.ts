import { inspect } from "node:util";
import { MockAgent } from "undici";
import { encodeFunctionData, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { golden, testKey } from "../../../test/fixtures/polymarket/golden.js";
import { venueMetrics } from "../metrics.js";
import { HttpTransport } from "../transport.js";
import { CONTRACTS, MAX_UINT256 } from "./constants.js";
import {
  approveCollateralCall,
  assertAllowedCall,
  redeemCall,
  RELAYER_ABI,
  RelayerClient,
  RELAYER_WAIT,
  RelayerPolicyError,
  setApprovalForAllCall,
  signBatch,
} from "./relayer.js";

const g = golden().relayerBatch[0]!;
const account = privateKeyToAccount(testKey(g.signerSeed));
const COND = "0x1111111111111111111111111111111111111111111111111111111111111111" as Hex;

describe("relayer batch signing", () => {
  it("matches the reference client", async () => {
    const calls = g.calls.map((c) => ({ target: c.target, value: BigInt(c.value), data: c.data }));
    for (const c of calls) assertAllowedCall(c);
    expect(await signBatch(account, g.wallet, calls, BigInt(g.nonce), BigInt(g.deadline))).toBe(g.signature);
    // The fixture calls are exactly what our builders produce.
    expect(approveCollateralCall(CONTRACTS.exchange)).toEqual({ ...calls[0], data: calls[0]!.data.toLowerCase() });
    expect(setApprovalForAllCall(CONTRACTS.ctfCollateralAdapter)).toEqual(calls[1]);
  });
});

describe("relayer allowlist", () => {
  const allowed = [
    approveCollateralCall(CONTRACTS.exchange),
    approveCollateralCall(CONTRACTS.negRiskExchange),
    setApprovalForAllCall(CONTRACTS.exchange),
    setApprovalForAllCall(CONTRACTS.negRiskExchange),
    setApprovalForAllCall(CONTRACTS.ctfCollateralAdapter),
    setApprovalForAllCall(CONTRACTS.negRiskCtfCollateralAdapter),
    redeemCall(COND, false),
    redeemCall(COND, true),
  ];
  it.each(allowed.map((c, i) => ({ c, i })))("allows call $i", ({ c }) =>
    expect(() => assertAllowedCall(c)).not.toThrow(),
  );

  const attacker = "0x000000000000000000000000000000000000dEaD" as Hex;
  const transfer = encodeFunctionData({
    abi: [
      {
        type: "function",
        name: "transfer",
        inputs: [{ type: "address" }, { type: "uint256" }],
        outputs: [{ type: "bool" }],
        stateMutability: "nonpayable",
      },
    ],
    args: [attacker, 1n],
  });
  const safeTransferFrom = encodeFunctionData({
    abi: [
      {
        type: "function",
        name: "safeTransferFrom",
        inputs: [{ type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes" }],
        outputs: [],
        stateMutability: "nonpayable",
      },
    ],
    args: [attacker, attacker, 1n, 1n, "0x"],
  });
  const rejected: [string, { target: Hex; value: bigint; data: Hex }][] = [
    ["pUSD.transfer", { target: CONTRACTS.pUSD, value: 0n, data: transfer }],
    ["CTF.safeTransferFrom", { target: CONTRACTS.ctf, value: 0n, data: safeTransferFrom }],
    [
      "approve to a foreign spender",
      {
        target: CONTRACTS.pUSD,
        value: 0n,
        data: encodeFunctionData({ abi: RELAYER_ABI, functionName: "approve", args: [attacker, MAX_UINT256] }),
      },
    ],
    [
      "approve a finite amount",
      {
        target: CONTRACTS.pUSD,
        value: 0n,
        data: encodeFunctionData({ abi: RELAYER_ABI, functionName: "approve", args: [CONTRACTS.exchange, 5n] }),
      },
    ],
    ["approve on the CTF", { ...approveCollateralCall(CONTRACTS.exchange), target: CONTRACTS.ctf }],
    [
      "setApprovalForAll to a foreign operator",
      {
        target: CONTRACTS.ctf,
        value: 0n,
        data: encodeFunctionData({ abi: RELAYER_ABI, functionName: "setApprovalForAll", args: [attacker, true] }),
      },
    ],
    ["setApprovalForAll on pUSD", { ...setApprovalForAllCall(CONTRACTS.exchange), target: CONTRACTS.pUSD }],
    ["redeem on a foreign target", { ...redeemCall(COND, false), target: attacker }],
    [
      "redeem with foreign collateral",
      {
        target: CONTRACTS.ctfCollateralAdapter,
        value: 0n,
        data: encodeFunctionData({
          abi: RELAYER_ABI,
          functionName: "redeemPositions",
          args: [attacker, "0x0000000000000000000000000000000000000000000000000000000000000000", COND, [1n, 2n]],
        }),
      },
    ],
    [
      "redeem with other index sets",
      {
        target: CONTRACTS.ctfCollateralAdapter,
        value: 0n,
        data: encodeFunctionData({
          abi: RELAYER_ABI,
          functionName: "redeemPositions",
          args: [CONTRACTS.pUSD, "0x0000000000000000000000000000000000000000000000000000000000000000", COND, [3n]],
        }),
      },
    ],
    ["non-zero value", { ...approveCollateralCall(CONTRACTS.exchange), value: 1n }],
    [
      "trailing bytes",
      { ...approveCollateralCall(CONTRACTS.exchange), data: `${approveCollateralCall(CONTRACTS.exchange).data}00` },
    ],
    ["empty data", { target: CONTRACTS.pUSD, value: 0n, data: "0x" }],
  ];
  it.each(rejected)("rejects %s", (_n, call) => expect(() => assertAllowedCall(call)).toThrow(RelayerPolicyError));
});

describe("RelayerClient", () => {
  let agent: MockAgent;
  let client: RelayerClient;
  const origin = "https://relayer.test";
  beforeEach(() => {
    agent = new MockAgent();
    agent.disableNetConnect();
    const transport = new HttpTransport({ origin, service: "relayer", dispatcher: agent, metrics: venueMetrics() });
    client = new RelayerClient({
      transport,
      apiKey: "relayer-key-1",
      apiKeyAddress: account.address,
      account,
      wallet: g.wallet,
      nowSec: () => 1_790_000_000,
      pollMs: 1,
      busyRetryMs: 1,
    });
  });
  afterEach(async () => agent.close());

  it("submits a signed WALLET batch with the relayer headers and re-fetches the nonce when stale", async () => {
    const pool = agent.get(origin);
    const params = { path: `/v1/account/transactions/params?address=${account.address}&type=WALLET`, method: "GET" };
    pool.intercept(params).reply(200, { address: account.address, nonce: "4" });
    // The error text is not trusted: the next nonce comes from the params endpoint.
    pool.intercept(params).reply(200, { address: account.address, nonce: "5" });
    const bodies: Record<string, unknown>[] = [];
    let headers: Record<string, string> = {};
    pool.intercept({ path: "/submit", method: "POST" }).reply(400, (opts) => {
      bodies.push(JSON.parse(String(opts.body)) as Record<string, unknown>);
      return { error: "batch nonce 4 does not match on-chain nonce 99" };
    });
    pool.intercept({ path: "/submit", method: "POST" }).reply(200, (opts) => {
      bodies.push(JSON.parse(String(opts.body)) as Record<string, unknown>);
      headers = opts.headers as Record<string, string>;
      return { state: "STATE_NEW", transactionID: "tx-1", transactionHash: "" };
    });
    const calls = g.calls.map((c) => ({ target: c.target, value: BigInt(c.value), data: c.data }));
    const res = await client.submit(calls);
    expect(res).toEqual({ transactionId: "tx-1", transactionHash: null, state: "STATE_NEW" });
    expect(bodies.map((b) => b.nonce)).toEqual(["4", "5"]);
    const b = bodies[1]!;
    expect(Object.keys(b)).toEqual(["type", "from", "to", "nonce", "signature", "metadata", "depositWalletParams"]);
    expect(b).toMatchObject({
      type: "WALLET",
      from: account.address,
      to: CONTRACTS.depositWalletFactory,
      metadata: "",
    });
    expect(b.depositWalletParams).toEqual({ depositWallet: g.wallet, deadline: "1790000600", calls: g.calls });
    // Same inputs as the golden vector (nonce 5, deadline 1790000600) → the same signature.
    expect(b.signature).toBe(g.signature);
    expect(headers.RELAYER_API_KEY ?? headers.relayer_api_key).toBe("relayer-key-1");
  });

  it("refuses disallowed calls before any request", async () => {
    await expect(client.submit([{ ...approveCollateralCall(CONTRACTS.exchange), value: 1n }])).rejects.toThrow(
      RelayerPolicyError,
    );
    await expect(client.submit([])).rejects.toThrow(RelayerPolicyError);
  });

  it("waits for confirmation and surfaces failures", async () => {
    const pool = agent.get(origin);
    pool
      .intercept({ path: "/v1/account/transactions/tx-1", method: "GET" })
      .reply(200, { state: "STATE_MINED", transaction_id: "tx-1", transaction_hash: "" });
    pool
      .intercept({ path: "/v1/account/transactions/tx-1", method: "GET" })
      .reply(200, { state: "STATE_CONFIRMED", transaction_id: "tx-1", transaction_hash: "0xabc" });
    const fast = { deadlineMs: 1_000, pollMs: 1 };
    expect(await client.wait({ transactionId: "tx-1", transactionHash: null, state: "STATE_NEW" }, fast)).toEqual({
      transactionId: "tx-1",
      transactionHash: "0xabc",
    });

    pool
      .intercept({ path: "/v1/account/transactions/tx-2", method: "GET" })
      .reply(200, { state: "STATE_FAILED", transaction_id: "tx-2", transaction_hash: null, error_msg: "reverted" });
    await expect(
      client.wait({ transactionId: "tx-2", transactionHash: null, state: "STATE_NEW" }, fast),
    ).rejects.toThrow("reverted");

    pool
      .intercept({ path: "/v1/account/transactions/tx-3", method: "GET" })
      .reply(200, { state: "STATE_MINED", transaction_id: "tx-3", transaction_hash: "" })
      .persist();
    await expect(
      client.wait({ transactionId: "tx-3", transactionHash: null, state: "STATE_NEW" }, { deadlineMs: 30, pollMs: 5 }),
    ).rejects.toMatchObject({ kind: "network", reason: "timeout" });
    expect(RELAYER_WAIT).toEqual({
      approvals: { deadlineMs: 60_000, pollMs: 1_000 },
      redeem: { deadlineMs: 600_000, pollMs: 2_000 },
    });
  });

  describe("a poll that fails while the transaction is in flight", () => {
    const path = "/v1/account/transactions/tx-1";
    const submitted = { transactionId: "tx-1", transactionHash: null, state: "STATE_NEW" as const };
    const confirmed = { state: "STATE_CONFIRMED", transaction_id: "tx-1", transaction_hash: "0xabc" };

    it("is retried: the batch must not be reported as failed and sent again", async () => {
      const pool = agent.get(origin);
      pool.intercept({ path, method: "GET" }).replyWithError(new Error("socket hang up"));
      pool.intercept({ path, method: "GET" }).reply(502, "bad gateway");
      pool.intercept({ path, method: "GET" }).reply(404, { error: "not found" });
      pool.intercept({ path, method: "GET" }).reply(200, {});
      pool.intercept({ path, method: "GET" }).reply(200, confirmed);
      expect(await client.wait(submitted, { deadlineMs: 1_000, pollMs: 1 })).toEqual({
        transactionId: "tx-1",
        transactionHash: "0xabc",
      });
    });

    it("ends in an unknown outcome at the deadline, naming the last failure", async () => {
      agent.get(origin).intercept({ path, method: "GET" }).reply(502, { error: "bad gateway" }).persist();
      await expect(client.wait(submitted, { deadlineMs: 30, pollMs: 5 })).rejects.toMatchObject({
        kind: "network",
        reason: "timeout",
        message: expect.stringContaining("last poll failed: bad gateway") as string,
      });
    });

    it("ends the wait at once when the credentials are rejected", async () => {
      agent.get(origin).intercept({ path, method: "GET" }).reply(401, { error: "invalid api key" });
      await expect(client.wait(submitted, { deadlineMs: 1_000, pollMs: 1 })).rejects.toMatchObject({ kind: "auth" });
    });

    it("waits as long as a rate limit asks, within the deadline", async () => {
      const pool = agent.get(origin);
      pool.intercept({ path, method: "GET" }).reply(429, { error: "slow down" }, { headers: { "retry-after": "1" } });
      pool.intercept({ path, method: "GET" }).reply(200, confirmed);
      const t0 = performance.now();
      await client.wait(submitted, { deadlineMs: 5_000, pollMs: 1 });
      expect(performance.now() - t0).toBeGreaterThan(900);
    });
  });

  it("backs off and resubmits with a fresh nonce while the wallet is busy", async () => {
    const pool = agent.get(origin);
    const params = { path: `/v1/account/transactions/params?address=${account.address}&type=WALLET`, method: "GET" };
    pool.intercept(params).reply(200, { address: account.address, nonce: "7" }).times(2);
    pool.intercept({ path: "/submit", method: "POST" }).reply(400, { error: "wallet has in-flight action" });
    pool
      .intercept({ path: "/submit", method: "POST" })
      .reply(200, { state: "STATE_NEW", transactionID: "tx-9", transactionHash: "" });
    const res = await client.submit([approveCollateralCall(CONTRACTS.exchange)]);
    expect(res.transactionId).toBe("tx-9");
  });

  it("reports deployment and hides the API key", async () => {
    agent
      .get(origin)
      .intercept({ path: `/deployed?address=${g.wallet}&type=WALLET`, method: "GET" })
      .reply(200, { deployed: true });
    expect(await client.deployed()).toBe(true);
    expect(JSON.stringify(client) + inspect(client)).not.toContain("relayer-key-1");
  });
});
