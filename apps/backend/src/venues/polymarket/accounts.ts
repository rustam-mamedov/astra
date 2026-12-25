import type { Logger } from "pino";
import { getAddress, isAddress, isAddressEqual } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { isVenueError } from "../errors.js";
import type { HttpTransport } from "../transport.js";
import type {
  AccountCredentials,
  AccountHandle,
  AccountSecrets,
  AccountVenue,
  Address,
  ApprovalsState,
  ClobCredentials,
  ConnectionStepName,
  HeartbeatReply,
  Hex,
  RedeemMarket,
  RedeemOutcome,
  StepCb,
  VenueBalances,
  VenuePosition,
  VerifyOptions,
  VerifyOutcome,
} from "../types.js";
import { L2Signer } from "./auth.js";
import type { ClobClient } from "./clob.js";
import { CONTRACTS } from "./constants.js";
import type { DataApiClient } from "./data-api.js";
import type { OnchainClient } from "./onchain.js";
import {
  approveCollateralCall,
  redeemCall,
  RELAYER_WAIT,
  RelayerClient,
  setApprovalForAllCall,
  walletDeployed,
} from "./relayer.js";
import { classifyDepositWallet } from "./wallet.js";

/** Per-step timeout of test connection. */
export const STEP_TIMEOUT_MS = 15_000;

export const CONNECTION_ERRORS = {
  invalidKey: "Invalid private key",
  invalidWallet: "Invalid wallet address",
  eoa: "EOA wallets are not supported yet — use your Polymarket wallet address",
  notDeposit: "Only Polymarket deposit wallets are supported (Proxy/Safe wallets are not supported yet)",
  noWallet: "Wallet not found on Polygon",
  closeOnly: "Account is in close-only mode",
  network: "Network error",
} as const;

/** The Relayer has no authenticated read-only endpoint: the first approvals batch is what checks the key. */
export const RELAYER_UNVERIFIED = "Relayer API key is verified on the first approvals transaction";
export const APPROVALS_MISSING = "Trading approvals are not set up — they can be set up after saving";

/** A step failure with the user-facing text (never contains secrets). */
export class StepError extends Error {
  override readonly name = "StepError";
}

/** Normalises the key (`0x` prefix) and derives the signer; `null` when it is not a valid secp256k1 key. */
export function signerOf(privateKey: string): { key: Hex; account: PrivateKeyAccount } | null {
  const t = privateKey.trim();
  const key = (/^0x/i.test(t) ? `0x${t.slice(2)}` : `0x${t}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) return null;
  try {
    return { key, account: privateKeyToAccount(key) };
  } catch {
    return null;
  }
}

export const shortAddr = (a: string): string => `${a.slice(0, 6)}…${a.slice(-4)}`;

function withTimeout<T>(p: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new StepError(`${CONNECTION_ERRORS.network} (no answer in ${ms / 1000} s)`)), ms);
    t.unref?.();
    const onAbort = () => reject(new StepError("Cancelled"));
    signal?.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => {
      clearTimeout(t);
      signal?.removeEventListener("abort", onAbort);
    });
  });
}

/** Text of a failed venue call inside a step. Transport errors never carry credentials (they are scrubbed). */
function venueText(err: unknown): string {
  if (err instanceof StepError) return err.message;
  if (isVenueError(err) && err.kind === "network") return CONNECTION_ERRORS.network;
  return err instanceof Error ? err.message : String(err);
}

function isNetwork(err: unknown): boolean {
  if (isVenueError(err)) return err.kind === "network" || err.kind === "restart";
  // viem RPC failures (all providers down / timed out).
  return (
    err instanceof Error &&
    /HttpRequestError|TimeoutError|WebSocketRequestError|fetch failed/i.test(`${err.name} ${err.message}`)
  );
}

/** An opened account: the signer, L2 signer and relayer client stay in private fields. */
class PolymarketHandle implements AccountHandle {
  readonly walletAddress: Address;
  readonly signerAddress: Address;
  #signer: PrivateKeyAccount;
  #l2: L2Signer;
  #relayer: RelayerClient;

  constructor(
    readonly accountId: string,
    creds: AccountCredentials,
    relayerTransport: HttpTransport,
    nowSec: () => number,
  ) {
    const s = signerOf(creds.privateKey);
    if (!s) throw new StepError(CONNECTION_ERRORS.invalidKey);
    this.#signer = s.account;
    this.walletAddress = getAddress(creds.walletAddress);
    this.signerAddress = s.account.address;
    this.#l2 = new L2Signer(this.signerAddress, creds.clobCreds);
    this.#relayer = new RelayerClient({
      transport: relayerTransport,
      apiKey: creds.relayerApiKey,
      apiKeyAddress: this.signerAddress,
      account: s.account,
      wallet: this.walletAddress,
      nowSec,
    });
  }

  get apiKey(): string {
    return this.#l2.apiKey;
  }
  get signer(): PrivateKeyAccount {
    return this.#signer;
  }
  get l2(): L2Signer {
    return this.#l2;
  }
  get relayer(): RelayerClient {
    return this.#relayer;
  }
  replaceCreds(c: ClobCredentials): void {
    this.#l2 = new L2Signer(this.signerAddress, c);
  }

  toJSON(): { accountId: string; walletAddress: Address } {
    return { accountId: this.accountId, walletAddress: this.walletAddress };
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `PolymarketAccount(${this.accountId}, ${this.walletAddress})`;
  }
}

export interface PolymarketAccountsOptions {
  clob: ClobClient;
  onchain: OnchainClient;
  data: DataApiClient;
  relayerTransport: HttpTransport;
  /** `ASTRA_CLOB_KEY_NONCE`: Astra derives its own API key instead of sharing the web UI's (nonce 0). */
  clobKeyNonce: number;
  stepTimeoutMs?: number;
  log?: Logger;
}

/** Accounts on the live venue. */
export class PolymarketAccounts implements AccountVenue {
  readonly venue = "polymarket" as const;
  private readonly stepMs: number;

  constructor(private readonly o: PolymarketAccountsOptions) {
    this.stepMs = o.stepTimeoutMs ?? STEP_TIMEOUT_MS;
  }

  private nowSec = (): number => this.o.clob.clock.nowSec();

  /** Test connection, 5 steps. Never throws for a failed check: the outcome names the step. */
  async verifyAccount(input: AccountSecrets, onStep: StepCb, opts: VerifyOptions = {}): Promise<VerifyOutcome> {
    let current: ConnectionStepName = "signer";
    const step = async <T>(name: ConnectionStepName, fn: () => Promise<T>): Promise<T> => {
      current = name;
      onStep(name, "running");
      return withTimeout(fn(), this.stepMs, opts.signal);
    };
    try {
      // 1. signer
      const signer = await step("signer", async () => signerOf(input.privateKey));
      if (!signer) throw new StepError(CONNECTION_ERRORS.invalidKey);
      const signerAddress = signer.account.address;
      onStep("signer", "ok", `Signer ${shortAddr(signerAddress)}`);

      // 2. wallet
      const wallet = await step("wallet", async () => {
        const address = input.walletAddress.trim().toLowerCase();
        if (!isAddress(address)) throw new StepError(CONNECTION_ERRORS.invalidWallet);
        return getAddress(address);
      });
      await step("wallet", () => this.checkWallet(signerAddress, wallet));
      const conflict = await step("wallet", async () => (opts.checkWallet ? opts.checkWallet(wallet) : null));
      if (conflict) throw new StepError(conflict);
      onStep("wallet", "ok", `Deposit wallet ${shortAddr(wallet)}`);

      // 3. CLOB
      const clobCreds = await step("clob", () => this.checkClob(signer.account));
      onStep("clob", "ok", "CLOB API key ready");

      // 4. relayer: no read-only check exists
      onStep("relayer", "running");
      onStep("relayer", "warning", RELAYER_UNVERIFIED);

      // 5. approvals, cash, positions value
      const r = await step("approvals", async () => {
        try {
          const [ba, value] = await Promise.all([
            this.o.onchain.balancesAndApprovals(wallet),
            this.o.data.value(wallet),
          ]);
          return { ...ba, value };
        } catch (err) {
          throw new StepError(isNetwork(err) ? CONNECTION_ERRORS.network : venueText(err));
        }
      });
      if (r.approvals.ok) onStep("approvals", "ok", "Trading approvals are set");
      else onStep("approvals", "warning", APPROVALS_MISSING);

      return {
        ok: true,
        account: {
          walletAddress: wallet,
          walletType: "DEPOSIT_WALLET",
          signerAddress,
          clobCreds,
          cash: r.cash,
          positionsValue: r.value,
          approvalsOk: r.approvals.ok,
        },
      };
    } catch (err) {
      const error =
        err instanceof StepError ? err.message : isNetwork(err) ? CONNECTION_ERRORS.network : venueText(err);
      onStep(current, "error", error);
      return { ok: false, failedStep: current, error };
    }
  }

  /** Wallet step: EOA → error; CREATE2 beacon / UUPS; relayer `/deployed` + `owner()`; otherwise by code. */
  private async checkWallet(signer: Address, wallet: Address): Promise<void> {
    if (isAddressEqual(signer, wallet)) throw new StepError(CONNECTION_ERRORS.eoa);
    if (classifyDepositWallet(signer, wallet)) return;
    try {
      const code = await this.o.onchain.getCode(wallet);
      if (!code) throw new StepError(CONNECTION_ERRORS.noWallet);
      // A deposit wallet from another factory generation: deployed per the Relayer and owned by this signer.
      if (await walletDeployed(this.o.relayerTransport, wallet)) {
        const owner = await this.o.onchain.contractOwner(wallet);
        if (owner && isAddressEqual(owner, signer)) return;
      }
      throw new StepError(CONNECTION_ERRORS.notDeposit);
    } catch (err) {
      if (err instanceof StepError) throw err;
      throw new StepError(isNetwork(err) ? CONNECTION_ERRORS.network : venueText(err));
    }
  }

  /** CLOB step: derive / create the key with the Astra nonce, a private L2 call, close-only. */
  private async checkClob(account: PrivateKeyAccount): Promise<ClobCredentials> {
    try {
      await this.o.clob.syncTime().catch(() => {});
      const creds = await this.o.clob.createOrDeriveApiKey(account, this.o.clobKeyNonce);
      const l2 = new L2Signer(account.address, creds);
      await this.o.clob.balanceAllowance(l2, "COLLATERAL");
      if (await this.o.clob.closedOnly(l2)) throw new StepError(CONNECTION_ERRORS.closeOnly);
      return creds;
    } catch (err) {
      if (err instanceof StepError) throw err;
      if (isNetwork(err)) throw new StepError(CONNECTION_ERRORS.network);
      throw new StepError(`CLOB authentication failed: ${venueText(err)}`);
    }
  }

  open(accountId: string, creds: AccountCredentials): AccountHandle {
    return new PolymarketHandle(accountId, creds, this.o.relayerTransport, this.nowSec);
  }

  close(): void {
    // Nothing pooled per account: transports are shared by the venue.
  }

  private h(handle: AccountHandle): PolymarketHandle {
    if (!(handle instanceof PolymarketHandle)) throw new Error("Not a Polymarket account handle");
    return handle;
  }

  async balances(handle: AccountHandle): Promise<VenueBalances> {
    return { cash: await this.o.onchain.pusdBalance(handle.walletAddress) };
  }

  positions(handle: AccountHandle): Promise<VenuePosition[]> {
    return this.o.data.positions(handle.walletAddress);
  }

  approvals(handle: AccountHandle): Promise<ApprovalsState> {
    return this.o.onchain.approvals(handle.walletAddress);
  }

  closedOnly(handle: AccountHandle): Promise<boolean> {
    return this.o.clob.closedOnly(this.h(handle).l2);
  }

  /** One WALLET batch of the six allowlisted calls, wait for `STATE_CONFIRMED`, refresh the CLOB view. */
  async setupApprovals(handle: AccountHandle): Promise<void> {
    const h = this.h(handle);
    const calls = [
      approveCollateralCall(CONTRACTS.exchange),
      approveCollateralCall(CONTRACTS.negRiskExchange),
      setApprovalForAllCall(CONTRACTS.exchange),
      setApprovalForAllCall(CONTRACTS.negRiskExchange),
      setApprovalForAllCall(CONTRACTS.ctfCollateralAdapter),
      setApprovalForAllCall(CONTRACTS.negRiskCtfCollateralAdapter),
    ];
    const submitted = await h.relayer.submit(calls, "astra: trading approvals");
    await h.relayer.wait(submitted, RELAYER_WAIT.approvals);
    // The batch is confirmed: a failed CLOB cache refresh must not read as a Relayer failure. The CLOB re-reads the
    // allowance on its own; an order refused meanwhile is an ordinary venue rejection.
    await this.o.clob.updateBalanceAllowance(h.l2, "COLLATERAL").catch((err: unknown) => {
      this.o.log?.warn({ err: String(err), accountId: h.accountId }, "CLOB allowance refresh after approvals failed");
    });
  }

  heartbeat(handle: AccountHandle, heartbeatId: string): Promise<HeartbeatReply> {
    return this.o.clob.heartbeat(this.h(handle).l2, heartbeatId);
  }

  async deriveCreds(handle: AccountHandle): Promise<ClobCredentials> {
    const h = this.h(handle);
    const creds = await this.o.clob.createOrDeriveApiKey(h.signer, this.o.clobKeyNonce);
    h.replaceCreds(creds);
    return creds;
  }
  async redeemable(_handle: AccountHandle, conditionIds: readonly string[]): Promise<Set<string>> {
    const d = await this.o.onchain.payoutDenominators(conditionIds as Hex[]);
    return new Set(conditionIds.filter((id) => (d.get(id as Hex) ?? 0n) > 0n));
  }

  /**
   * One Relayer batch of `redeemPositions` calls through the collateral adapters; the payout is read from
   * the receipt's pUSD transfers (`null` when the receipt cannot be read).
   */
  async redeem(
    handle: AccountHandle,
    markets: readonly RedeemMarket[],
    onSubmitted: (txId: string) => void,
  ): Promise<RedeemOutcome> {
    const h = this.h(handle);
    const calls = markets.map((m) => redeemCall(m.conditionId as Hex, m.negRisk));
    const submitted = await h.relayer.submit(calls, "astra: redeem");
    onSubmitted(submitted.transactionId);
    return this.redeemDone(h, await h.relayer.wait(submitted, RELAYER_WAIT.redeem));
  }

  async redeemWait(handle: AccountHandle, txId: string): Promise<RedeemOutcome> {
    const h = this.h(handle);
    return this.redeemDone(
      h,
      await h.relayer.wait({ transactionId: txId, transactionHash: null, state: "STATE_NEW" }, RELAYER_WAIT.redeem),
    );
  }

  /** The payout from the receipt's pUSD transfers (`null` when the receipt cannot be read). */
  private async redeemDone(h: PolymarketHandle, done: { transactionHash: Hex }): Promise<RedeemOutcome> {
    const payout = await this.o.onchain.pusdReceived(done.transactionHash, h.walletAddress).catch((err: unknown) => {
      this.o.log?.warn({ err: String(err), accountId: h.accountId }, "redeem receipt read failed");
      return null;
    });
    return { txHash: done.transactionHash, payout };
  }

  tokenBalances(handle: AccountHandle, tokenIds: readonly string[]): Promise<Map<string, bigint>> {
    return this.o.onchain.tokenBalances(handle.walletAddress, tokenIds);
  }
}
