import { setTimeout as sleep } from "node:timers/promises";
import { decodeFunctionData, encodeFunctionData, getAddress, parseAbi, type Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { isVenueError, VenueError } from "../errors.js";
import type { HttpTransport } from "../transport.js";
import type { Address } from "../types.js";
import { compactJson } from "../json.js";
import {
  CHAIN_ID,
  CONTRACTS,
  DEPOSIT_WALLET_DOMAIN_NAME,
  DEPOSIT_WALLET_DOMAIN_VERSION,
  MAX_UINT256,
  ZERO_BYTES32,
} from "./constants.js";

/**
 * Gasless relayer client for the deposit wallet. The wallet executes a
 * `Batch` of calls signed (EIP-712, domain `DepositWallet` v1) by its owner EOA.
 *
 * **Allowlist.** Every call is checked before signing: only
 * - `pUSD.approve(exchange | negRiskExchange, MAX_UINT256)`,
 * - `CTF.setApprovalForAll(exchange | negRiskExchange | ctfCollateralAdapter | negRiskCtfCollateralAdapter, true)`,
 * - `redeemPositions(pUSD, 0x0, conditionId, [1, 2])` on a collateral adapter,
 * with `value = 0` and calldata that re-encodes byte-for-byte. There is no transfer path.
 */

export const RELAYER_ABI = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function setApprovalForAll(address operator, bool approved)",
  "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
]);

export interface RelayerCall {
  target: Address;
  value: bigint;
  data: Hex;
}

export class RelayerPolicyError extends Error {
  override readonly name = "RelayerPolicyError";
}

const eq = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const COLLATERAL_SPENDERS: readonly Address[] = [CONTRACTS.exchange, CONTRACTS.negRiskExchange];
const CTF_OPERATORS: readonly Address[] = [
  CONTRACTS.exchange,
  CONTRACTS.negRiskExchange,
  CONTRACTS.ctfCollateralAdapter,
  CONTRACTS.negRiskCtfCollateralAdapter,
];
const REDEEM_TARGETS: readonly Address[] = [CONTRACTS.ctfCollateralAdapter, CONTRACTS.negRiskCtfCollateralAdapter];

/** Throws `RelayerPolicyError` unless the call is on the allowlist. */
export function assertAllowedCall(call: RelayerCall): void {
  if (call.value !== 0n) throw new RelayerPolicyError("Relayer calls must not carry value");
  let decoded: ReturnType<typeof decodeFunctionData<typeof RELAYER_ABI>>;
  try {
    decoded = decodeFunctionData({ abi: RELAYER_ABI, data: call.data });
  } catch {
    throw new RelayerPolicyError(`Call ${call.data.slice(0, 10)} to ${call.target} is not allowed`);
  }
  // Canonical encoding only: no trailing bytes or dirty padding smuggled past the decoder.
  if (
    !eq(encodeFunctionData({ abi: RELAYER_ABI, ...decoded } as Parameters<typeof encodeFunctionData>[0]), call.data)
  ) {
    throw new RelayerPolicyError("Non-canonical calldata");
  }
  switch (decoded.functionName) {
    case "approve": {
      const [spender, amount] = decoded.args;
      if (eq(call.target, CONTRACTS.pUSD) && COLLATERAL_SPENDERS.some((s) => eq(s, spender)) && amount === MAX_UINT256)
        return;
      break;
    }
    case "setApprovalForAll": {
      const [operator, approved] = decoded.args;
      if (eq(call.target, CONTRACTS.ctf) && CTF_OPERATORS.some((o) => eq(o, operator)) && approved) return;
      break;
    }
    case "redeemPositions": {
      const [collateral, parent, , indexSets] = decoded.args;
      if (
        REDEEM_TARGETS.some((t) => eq(t, call.target)) &&
        eq(collateral, CONTRACTS.pUSD) &&
        parent === ZERO_BYTES32 &&
        indexSets.length === 2 &&
        indexSets[0] === 1n &&
        indexSets[1] === 2n
      ) {
        return;
      }
      break;
    }
  }
  throw new RelayerPolicyError(`${decoded.functionName} on ${call.target} with these arguments is not allowed`);
}

export const approveCollateralCall = (spender: Address): RelayerCall => ({
  target: CONTRACTS.pUSD,
  value: 0n,
  data: encodeFunctionData({ abi: RELAYER_ABI, functionName: "approve", args: [spender, MAX_UINT256] }),
});

export const setApprovalForAllCall = (operator: Address): RelayerCall => ({
  target: CONTRACTS.ctf,
  value: 0n,
  data: encodeFunctionData({ abi: RELAYER_ABI, functionName: "setApprovalForAll", args: [operator, true] }),
});

export const redeemCall = (conditionId: Hex, negRisk: boolean): RelayerCall => ({
  target: negRisk ? CONTRACTS.negRiskCtfCollateralAdapter : CONTRACTS.ctfCollateralAdapter,
  value: 0n,
  data: encodeFunctionData({
    abi: RELAYER_ABI,
    functionName: "redeemPositions",
    args: [CONTRACTS.pUSD, ZERO_BYTES32, conditionId, [1n, 2n]],
  }),
});

export const BATCH_TYPES = {
  Batch: [
    { name: "wallet", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
    { name: "calls", type: "Call[]" },
  ],
  Call: [
    { name: "target", type: "address" },
    { name: "value", type: "uint256" },
    { name: "data", type: "bytes" },
  ],
} as const;

export async function signBatch(
  account: PrivateKeyAccount,
  wallet: Address,
  calls: readonly RelayerCall[],
  nonce: bigint,
  deadline: bigint,
  chainId = CHAIN_ID,
): Promise<Hex> {
  return account.signTypedData({
    domain: {
      name: DEPOSIT_WALLET_DOMAIN_NAME,
      version: DEPOSIT_WALLET_DOMAIN_VERSION,
      chainId,
      verifyingContract: wallet,
    },
    types: BATCH_TYPES,
    primaryType: "Batch",
    message: { wallet, nonce, deadline, calls: calls.map((c) => ({ target: c.target, value: c.value, data: c.data })) },
  });
}

export type RelayerState =
  "STATE_NEW" | "STATE_EXECUTED" | "STATE_MINED" | "STATE_CONFIRMED" | "STATE_INVALID" | "STATE_FAILED";

export interface RelayerSubmitResult {
  transactionId: string;
  transactionHash: Hex | null;
  state: RelayerState;
}

export interface RelayerOutcome {
  transactionId: string;
  transactionHash: Hex;
}

export interface RelayerClientOptions {
  transport: HttpTransport;
  apiKey: string;
  apiKeyAddress: Address;
  account: PrivateKeyAccount;
  wallet: Address;
  /** Unix seconds (venue clock). */
  nowSec?: () => number;
  deadlineSec?: number;
  /** Default poll interval of `wait`; back-off on a rate limit and before re-fetching a mismatched nonce. */
  pollMs?: number;
  /** Back-off when the wallet has an action in flight (default 5 s). */
  busyRetryMs?: number;
  submitAttempts?: number;
  chainId?: number;
}

const NONCE_MISMATCH = /batch nonce\s+(\d+)\s+does not match on-chain nonce\s+(\d+)/i;
const WALLET_BUSY = /wallet busy.*active action|wallet has in-flight action/i;
const TERMINAL_OK: readonly RelayerState[] = ["STATE_CONFIRMED"];

export interface RelayerWaitOptions {
  /** Give up (outcome unknown) after this long. */
  deadlineMs: number;
  pollMs: number;
  signal?: AbortSignal;
}

/** Deadline and poll interval per use. */
export const RELAYER_WAIT = {
  approvals: { deadlineMs: 60_000, pollMs: 1_000 },
  redeem: { deadlineMs: 600_000, pollMs: 2_000 },
} as const satisfies Record<string, RelayerWaitOptions>;
const TERMINAL_FAIL: readonly RelayerState[] = ["STATE_FAILED", "STATE_INVALID"];

/** `GET /deployed?address=<wallet>&type=WALLET` (public, no authentication). */
export async function walletDeployed(
  transport: HttpTransport,
  address: Address,
  headers: Record<string, string> = {},
): Promise<boolean> {
  const res = await transport.get<{ deployed?: unknown }>("/deployed", { address, type: "WALLET" }, { headers });
  if (typeof res.body?.deployed !== "boolean")
    throw new VenueError("unknown", "Relayer /deployed: unexpected response");
  return res.body.deployed;
}

export class RelayerClient {
  private readonly headers: Record<string, string>;
  readonly wallet: Address;

  constructor(private readonly o: RelayerClientOptions) {
    this.headers = { RELAYER_API_KEY: o.apiKey, RELAYER_API_KEY_ADDRESS: getAddress(o.apiKeyAddress) };
    this.wallet = getAddress(o.wallet);
  }

  private now(): number {
    return this.o.nowSec?.() ?? Math.floor(Date.now() / 1000);
  }

  async nonce(): Promise<bigint> {
    const res = await this.o.transport.get<{ nonce?: unknown }>(
      "/v1/account/transactions/params",
      { address: this.o.account.address, type: "WALLET" },
      { headers: this.headers },
    );
    const n = res.body?.nonce;
    if (typeof n !== "string" || !/^\d+$/.test(n))
      throw new VenueError("unknown", "Relayer returned a missing or non-numeric nonce");
    return BigInt(n);
  }

  deployed(address: Address = this.wallet): Promise<boolean> {
    return walletDeployed(this.o.transport, address, this.headers);
  }

  /**
   * Signs and submits the batch; retries rate limits, a busy wallet and a stale nonce. The nonce is always
   * fetched again from the relayer before re-signing, never taken from the error text.
   */
  async submit(calls: readonly RelayerCall[], metadata = ""): Promise<RelayerSubmitResult> {
    if (calls.length === 0) throw new RelayerPolicyError("Empty batch");
    if (metadata.length > 500) throw new RelayerPolicyError("metadata must be at most 500 characters");
    for (const c of calls) assertAllowedCall(c);
    const attempts = this.o.submitAttempts ?? 10;
    let nonce: bigint | null = null;
    for (let attempt = 0; ; attempt++) {
      nonce ??= await this.nonce();
      try {
        return await this.submitOnce(calls, metadata, nonce);
      } catch (err) {
        if (!(err instanceof VenueError) || attempt >= attempts) throw err;
        if (err.httpStatus === 400 && NONCE_MISMATCH.test(err.message)) {
          nonce = null;
          // Re-fetch the nonce and re-sign, after a short pause in case the Relayer lags the chain.
          await sleep(this.o.pollMs ?? 1_000);
          continue;
        }
        if (err.httpStatus === 400 && WALLET_BUSY.test(err.message)) {
          nonce = null;
          await sleep(err.retryAfterMs ?? this.o.busyRetryMs ?? 5_000);
          continue;
        }
        if (err.kind === "rate_limit") {
          nonce = null;
          await sleep(err.retryAfterMs ?? this.o.pollMs ?? 2_000);
          continue;
        }
        throw err;
      }
    }
  }

  private async submitOnce(
    calls: readonly RelayerCall[],
    metadata: string,
    nonce: bigint,
  ): Promise<RelayerSubmitResult> {
    const deadline = BigInt(this.now() + (this.o.deadlineSec ?? 600));
    const signature = await signBatch(this.o.account, this.wallet, calls, nonce, deadline, this.o.chainId);
    const body = compactJson({
      type: "WALLET",
      from: this.o.account.address,
      to: CONTRACTS.depositWalletFactory,
      nonce: nonce.toString(),
      signature,
      metadata,
      depositWalletParams: {
        depositWallet: this.wallet,
        deadline: deadline.toString(),
        calls: calls.map((c) => ({ target: c.target, value: c.value.toString(), data: c.data })),
      },
    });
    const res = await this.o.transport.request<{ state?: unknown; transactionID?: unknown; transactionHash?: unknown }>(
      {
        method: "POST",
        path: "/submit",
        body,
        headers: this.headers,
      },
    );
    const b = res.body;
    if (typeof b?.transactionID !== "string" || typeof b.state !== "string")
      throw new VenueError("unknown", "Relayer /submit: unexpected response");
    return {
      transactionId: b.transactionID,
      transactionHash: typeof b.transactionHash === "string" && b.transactionHash ? (b.transactionHash as Hex) : null,
      state: b.state as RelayerState,
    };
  }

  async transaction(
    id: string,
  ): Promise<{ state: RelayerState; transactionHash: Hex | null; errorMsg: string | null }> {
    const res = await this.o.transport.get<Record<string, unknown>>(
      `/v1/account/transactions/${encodeURIComponent(id)}`,
      undefined,
      {
        headers: this.headers,
        route: "GET /v1/account/transactions/:id",
      },
    );
    const b = res.body;
    const tx = (Array.isArray(b) ? b[0] : b) as Record<string, unknown> | undefined;
    if (!tx || typeof tx.state !== "string")
      throw new VenueError("unknown", "Relayer transaction: unexpected response");
    const h = tx.transaction_hash ?? tx.transactionHash;
    return {
      state: tx.state as RelayerState,
      transactionHash: typeof h === "string" && h ? (h as Hex) : null,
      errorMsg: typeof tx.error_msg === "string" ? tx.error_msg : null,
    };
  }

  /**
   * Polls until confirmed (→ hash) or failed (→ throws). A failed poll says nothing about the transaction, so it is
   * retried until the deadline: giving up early would report a batch that is still in flight as failed, and the
   * caller could send it again. Only rejected credentials end the wait at once. Past `deadlineMs` throws a
   * `network`/`timeout` error (outcome unknown). Use `RELAYER_WAIT.approvals` / `RELAYER_WAIT.redeem`.
   */
  async wait(submitted: RelayerSubmitResult, opts: RelayerWaitOptions): Promise<RelayerOutcome> {
    const { deadlineMs, pollMs, signal } = opts;
    const until = Date.now() + deadlineMs;
    let pollError: VenueError | null;
    for (;;) {
      signal?.throwIfAborted();
      let tx: Awaited<ReturnType<RelayerClient["transaction"]>> | null = null;
      try {
        tx = await this.transaction(submitted.transactionId);
        pollError = null;
      } catch (err) {
        if (!isVenueError(err) || err.kind === "auth") throw err;
        pollError = err;
      }
      if (tx && TERMINAL_OK.includes(tx.state)) {
        const hash = tx.transactionHash ?? submitted.transactionHash;
        if (!hash)
          throw new VenueError("unknown", `Relayer transaction ${submitted.transactionId} confirmed without a hash`);
        return { transactionId: submitted.transactionId, transactionHash: hash };
      }
      if (tx && TERMINAL_FAIL.includes(tx.state)) {
        throw new VenueError(
          "unknown",
          tx.errorMsg ?? `Relayer transaction ${submitted.transactionId} ended in ${tx.state}`,
        );
      }
      const left = until - Date.now();
      if (left <= 0) break;
      await sleep(Math.min(Math.max(pollMs, pollError?.retryAfterMs ?? 0), left), undefined, { signal });
    }
    throw new VenueError(
      "network",
      `Relayer transaction ${submitted.transactionId} not terminal after ${deadlineMs} ms` +
        (pollError ? ` (last poll failed: ${pollError.message})` : ""),
      null,
      null,
      "timeout",
    );
  }

  toJSON(): { wallet: Address } {
    return { wallet: this.wallet };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `RelayerClient(${this.wallet})`;
  }
}
