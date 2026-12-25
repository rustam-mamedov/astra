import {
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  createPublicClient,
  fallback,
  http,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
  webSocket,
  type ContractFunctionParameters,
  type PublicClient,
  type Transport,
} from "viem";
import { polygon } from "viem/chains";
import type { Address, ApprovalsState, Hex } from "../types.js";
import { CONTRACTS } from "./constants.js";

/**
 * Read-only Polygon access: viem public client over `POLYGON_RPC_URLS` with a fallback
 * transport (5 s per call, one retry per provider) and Multicall3 for balances, approvals, payout
 * denominators and token balances. Nothing here signs or sends transactions.
 *
 * Allowance threshold: an exchange counts as approved when `pUSD.allowance(wallet, exchange) >=
 * minAllowance` (default 1, i.e. `> 0`). The Relayer grants `maxUint256`;
 * a spent-down allowance still passes and an order it cannot cover is rejected by the CLOB with a
 * `balance` error. The reference client demands exactly `maxUint256`, which would flag a partially
 * consumed max allowance as missing forever on tokens that decrement it.
 */

export const ERC20_ABI = parseAbi([
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
]);

const TRANSFER_ABI = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);

export const OWNABLE_ABI = parseAbi(["function owner() view returns (address)"]);

export const CTF_ABI = parseAbi([
  "function isApprovedForAll(address owner, address operator) view returns (bool)",
  "function balanceOf(address owner, uint256 id) view returns (uint256)",
  "function payoutDenominator(bytes32 conditionId) view returns (uint256)",
]);

export const DEFAULT_RPC_TIMEOUT_MS = 5_000;
/** Calldata bytes per `aggregate3` call; large enough that the calls of one method go in one `eth_call`. */
const MULTICALL_BATCH_BYTES = 32_768;

export interface OnchainOptions {
  /** `POLYGON_RPC_URLS` (http(s) or ws(s)), in priority order. */
  rpcUrls?: readonly string[];
  timeoutMs?: number;
  retryCount?: number;
  /** Tests: a custom viem transport instead of the RPC URLs. */
  transport?: Transport;
  /** Tests: a ready client. */
  client?: PublicClient;
  /** Minimum pUSD allowance per exchange that counts as approved (default `1n`). */
  minAllowance?: bigint;
}

export interface BalancesAndApprovals {
  /** `pUSD.balanceOf(wallet)`, micros. */
  cash: bigint;
  approvals: ApprovalsState;
}

type Call = ContractFunctionParameters;

function rpcTransport(urls: readonly string[], timeout: number, retryCount: number): Transport {
  if (urls.length === 0) throw new Error("POLYGON_RPC_URLS is empty");
  const transports = urls.map((u) =>
    /^wss?:/i.test(u) ? webSocket(u, { timeout, retryCount }) : http(u, { timeout, retryCount }),
  );
  return transports.length === 1 ? transports[0] : fallback(transports, { rank: false, retryCount: 0 });
}

export class OnchainClient {
  readonly client: PublicClient;
  private readonly minAllowance: bigint;

  constructor(opts: OnchainOptions) {
    this.minAllowance = opts.minAllowance !== undefined && opts.minAllowance > 1n ? opts.minAllowance : 1n;
    if (opts.client) {
      this.client = opts.client;
      return;
    }
    const transport =
      opts.transport ??
      rpcTransport(opts.rpcUrls ?? [], opts.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS, opts.retryCount ?? 1);
    this.client = createPublicClient({
      chain: polygon,
      transport,
      batch: { multicall: true },
    }) as PublicClient;
  }

  private async multicall(calls: readonly Call[]): Promise<unknown[]> {
    if (calls.length === 0) return [];
    return (await this.client.multicall({
      contracts: calls,
      allowFailure: false,
      batchSize: MULTICALL_BATCH_BYTES,
    })) as unknown[];
  }

  private static balanceCall(wallet: Address): Call {
    return { address: CONTRACTS.pUSD, abi: ERC20_ABI, functionName: "balanceOf", args: [wallet] };
  }

  private static approvalCalls(wallet: Address): Call[] {
    const allowance = (spender: Address): Call => ({
      address: CONTRACTS.pUSD,
      abi: ERC20_ABI,
      functionName: "allowance",
      args: [wallet, spender],
    });
    const approved = (op: Address): Call => ({
      address: CONTRACTS.ctf,
      abi: CTF_ABI,
      functionName: "isApprovedForAll",
      args: [wallet, op],
    });
    return [
      allowance(CONTRACTS.exchange),
      allowance(CONTRACTS.negRiskExchange),
      approved(CONTRACTS.exchange),
      approved(CONTRACTS.negRiskExchange),
      approved(CONTRACTS.ctfCollateralAdapter),
      approved(CONTRACTS.negRiskCtfCollateralAdapter),
    ];
  }

  private toApprovals(r: readonly unknown[]): ApprovalsState {
    const collateral = { exchange: r[0] as bigint, negRiskExchange: r[1] as bigint };
    const ctf = {
      exchange: r[2] as boolean,
      negRiskExchange: r[3] as boolean,
      ctfAdapter: r[4] as boolean,
      negRiskAdapter: r[5] as boolean,
    };
    const ok =
      collateral.exchange >= this.minAllowance &&
      collateral.negRiskExchange >= this.minAllowance &&
      Object.values(ctf).every((v) => v === true);
    return { collateral, ctf, ok };
  }

  /** `pUSD.balanceOf(wallet)`, micros (pUSD has 6 decimals). */
  async pusdBalance(wallet: Address): Promise<bigint> {
    const [cash] = await this.multicall([OnchainClient.balanceCall(wallet)]);
    return cash as bigint;
  }

  /** Both pUSD allowances and the four `CTF.isApprovedForAll` in one multicall. */
  async approvals(wallet: Address): Promise<ApprovalsState> {
    return this.toApprovals(await this.multicall(OnchainClient.approvalCalls(wallet)));
  }

  /** Cash and approvals in one multicall (account sync). */
  async balancesAndApprovals(wallet: Address): Promise<BalancesAndApprovals> {
    const [cash, ...rest] = await this.multicall([
      OnchainClient.balanceCall(wallet),
      ...OnchainClient.approvalCalls(wallet),
    ]);
    return { cash: cash as bigint, approvals: this.toApprovals(rest) };
  }

  /** Deployed bytecode, `null` when the address has none. */
  async getCode(address: Address): Promise<Hex | null> {
    const code = await this.client.getCode({ address });
    return code && code !== "0x" ? code : null;
  }

  /**
   * `owner()` of a contract (deposit wallets expose it), `null` when the call reverts or returns nothing —
   * then the address is not a wallet this signer controls. RPC failures throw.
   */
  async contractOwner(address: Address): Promise<Address | null> {
    try {
      return await this.client.readContract({ address, abi: OWNABLE_ABI, functionName: "owner" });
    } catch (err) {
      if (
        err instanceof BaseError &&
        err.walk((e) => e instanceof ContractFunctionRevertedError || e instanceof ContractFunctionZeroDataError)
      )
        return null;
      throw err;
    }
  }

  /** `CTF.payoutDenominator(conditionId)` per condition; `> 0` = payouts reported, redeemable. */
  async payoutDenominators(conditionIds: readonly Hex[]): Promise<Map<Hex, bigint>> {
    const ids = [...new Set(conditionIds)];
    const r = await this.multicall(
      ids.map((id) => ({
        address: CONTRACTS.ctf,
        abi: CTF_ABI,
        functionName: "payoutDenominator",
        args: [id],
      })),
    );
    return new Map(ids.map((id, i) => [id, r[i] as bigint]));
  }

  /**
   * pUSD the wallet received in a mined transaction: the sum of pUSD `Transfer` logs to it in the receipt
   * (the redeem payout).
   */
  async pusdReceived(txHash: Hex, wallet: Address): Promise<bigint> {
    const receipt = await this.client.getTransactionReceipt({ hash: txHash });
    const logs = parseEventLogs({ abi: TRANSFER_ABI, eventName: "Transfer", logs: receipt.logs });
    let total = 0n;
    for (const l of logs) {
      if (isAddressEqual(l.address, CONTRACTS.pUSD) && isAddressEqual(l.args.to, wallet)) total += l.args.value;
    }
    return total;
  }

  /** `CTF.balanceOf(wallet, tokenId)` per token (shares, micros — outcome tokens have 6 decimals). */
  async tokenBalances(wallet: Address, tokenIds: readonly string[]): Promise<Map<string, bigint>> {
    const ids = [...new Set(tokenIds)];
    const r = await this.multicall(
      ids.map((id) => ({
        address: CONTRACTS.ctf,
        abi: CTF_ABI,
        functionName: "balanceOf",
        args: [wallet, BigInt(id)],
      })),
    );
    return new Map(ids.map((id, i) => [id, r[i] as bigint]));
  }
}
