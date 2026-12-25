import { createHash, randomUUID } from "node:crypto";
import { getAddress, isAddressEqual } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { APPROVALS_MISSING, CONNECTION_ERRORS, shortAddr, signerOf, StepError } from "../polymarket/accounts.js";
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
import { SimWallets, type SimWallet } from "./wallets.js";

/**
 * Sim accounts: any credentials pass, and a prefix of the key picks the behaviour:
 * - private key or relayer key starting with `bad` → signer error `Invalid private key`;
 * - key `nowallet…` → wallet error `This signer does not control the wallet`;
 * - key `noapprove…` → approvals warning; `setupApprovals` sets them after `approvalsDelayMs` (5 s).
 * A real hex key signs with itself; any other key (`noapprove…`) signs with the derived key `sha256(key)`
 * (`simSigningKey`), so sim orders carry real signatures the sim exchange can verify.
 * Wallet state lives in `SimWallets`, shared with the sim exchange: cash starts at `SIM_INITIAL_CASH`,
 * matching moves cash and positions. `open` registers the account's CLOB api key with the store.
 */

export const SIM_NO_WALLET = "This signer does not control the wallet";

const prefixOf = (s: string) => s.trim().toLowerCase();
const h = (s: string) => createHash("sha256").update(s).digest();

/** The key sim orders are signed with: a real hex key as is, otherwise `sha256(trimmed lowercase key)`. */
export function simSigningKey(privateKey: string): Hex {
  return signerOf(privateKey)?.key ?? `0x${h(prefixOf(privateKey)).toString("hex")}`;
}

/** Deterministic per signer and nonce, like a derived key. Never a real venue credential. */
function fakeCreds(signer: Address): ClobCredentials {
  const d = h(`astra-sim/clob\0${signer.toLowerCase()}`);
  const hex = d.toString("hex");
  return {
    apiKey: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`,
    secret: h(`astra-sim/secret\0${hex}`).toString("base64url"),
    passphrase: h(`astra-sim/pass\0${hex}`).toString("hex").slice(0, 32),
  };
}

class SimHandle implements AccountHandle {
  constructor(
    readonly accountId: string,
    readonly walletAddress: Address,
    readonly signerAddress: Address,
    readonly apiKey: string,
  ) {}
  toJSON(): { accountId: string; walletAddress: Address } {
    return { accountId: this.accountId, walletAddress: this.walletAddress };
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `SimAccount(${this.accountId}, ${this.walletAddress})`;
  }
}

export interface SimAccountsOptions {
  initialCash: bigint;
  /** Wallet store shared with the sim exchange; a private one (with `initialCash`) when omitted. */
  wallets?: SimWallets;
  approvalsDelayMs?: number;
  /** Tests: latency of each connection step. */
  stepDelayMs?: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.());

export class SimAccounts implements AccountVenue {
  readonly venue = "sim" as const;
  readonly wallets: SimWallets;

  constructor(private readonly o: SimAccountsOptions) {
    this.wallets = o.wallets ?? new SimWallets(o.initialCash);
  }

  private state(wallet: Address, approvalsOk = true): SimWallet {
    return this.wallets.wallet(wallet, approvalsOk);
  }

  async verifyAccount(input: AccountSecrets, onStep: StepCb, opts: VerifyOptions = {}): Promise<VerifyOutcome> {
    let current: ConnectionStepName = "signer";
    const run = async (name: ConnectionStepName) => {
      current = name;
      onStep(name, "running");
      if (this.o.stepDelayMs) await sleep(this.o.stepDelayMs);
      opts.signal?.throwIfAborted();
    };
    const key = prefixOf(input.privateKey);
    try {
      await run("signer");
      if (key.startsWith("bad") || prefixOf(input.relayerApiKey).startsWith("bad"))
        throw new StepError(CONNECTION_ERRORS.invalidKey);
      const mockKey = key.startsWith("nowallet") || key.startsWith("noapprove");
      const real = mockKey ? null : signerOf(input.privateKey);
      if (!mockKey && !real) throw new StepError(CONNECTION_ERRORS.invalidKey);
      const signerAddress = real ? real.account.address : privateKeyToAccount(simSigningKey(key)).address;
      onStep("signer", "ok", `Signer ${shortAddr(signerAddress)}`);

      await run("wallet");
      const wallet = getAddress(input.walletAddress.trim().toLowerCase());
      if (key.startsWith("nowallet")) throw new StepError(SIM_NO_WALLET);
      if (isAddressEqual(wallet, signerAddress)) throw new StepError(CONNECTION_ERRORS.eoa);
      const conflict = opts.checkWallet ? await opts.checkWallet(wallet) : null;
      if (conflict) throw new StepError(conflict);
      onStep("wallet", "ok", `Deposit wallet ${shortAddr(wallet)}`);

      await run("clob");
      const clobCreds = fakeCreds(signerAddress);
      const known = this.wallets.peek(wallet);
      const s = known ?? { cash: this.wallets.initialCash, approvalsOk: !key.startsWith("noapprove") };
      onStep("clob", "ok", "CLOB API key ready");

      await run("relayer");
      onStep("relayer", "ok", "Relayer API key accepted");

      await run("approvals");
      const approvalsOk = known ? known.approvalsOk : s.approvalsOk;
      if (approvalsOk) onStep("approvals", "ok", "Trading approvals are set");
      else onStep("approvals", "warning", APPROVALS_MISSING);
      return {
        ok: true,
        account: {
          walletAddress: wallet,
          walletType: "DEPOSIT_WALLET",
          signerAddress,
          clobCreds,
          cash: s.cash,
          positionsValue: 0n,
          approvalsOk,
        },
      };
    } catch (err) {
      const error = err instanceof StepError ? err.message : err instanceof Error ? err.message : String(err);
      onStep(current, "error", error);
      return { ok: false, failedStep: current, error };
    }
  }

  open(accountId: string, creds: AccountCredentials, st: { approvalsOk: boolean }): AccountHandle {
    const wallet = getAddress(creds.walletAddress);
    const s = this.state(wallet, st.approvalsOk);
    this.wallets.setApprovals(wallet, st.approvalsOk || s.approvalsOk);
    this.wallets.registerKey(creds.clobCreds, creds.signerAddress, wallet);
    return new SimHandle(accountId, wallet, getAddress(creds.signerAddress), creds.clobCreds.apiKey);
  }

  close(): void {}

  async balances(handle: AccountHandle): Promise<VenueBalances> {
    // On-chain view: unconfirmed trade cash excluded (the engine adds it back from its own trades).
    return { cash: this.wallets.balance(handle.walletAddress) };
  }

  async positions(handle: AccountHandle): Promise<VenuePosition[]> {
    return this.wallets.positions(handle.walletAddress);
  }

  async approvals(handle: AccountHandle): Promise<ApprovalsState> {
    const ok = this.state(handle.walletAddress).approvalsOk;
    const allowance = ok ? (1n << 256n) - 1n : 0n;
    return {
      collateral: { exchange: allowance, negRiskExchange: allowance },
      ctf: { exchange: ok, negRiskExchange: ok, ctfAdapter: ok, negRiskAdapter: ok },
      ok,
    };
  }

  async closedOnly(): Promise<boolean> {
    return false;
  }

  async setupApprovals(handle: AccountHandle): Promise<void> {
    await sleep(this.o.approvalsDelayMs ?? 5_000);
    this.wallets.setApprovals(handle.walletAddress, true);
  }

  async heartbeat(): Promise<HeartbeatReply> {
    return { accepted: true, heartbeatId: randomUUID() };
  }

  async deriveCreds(handle: AccountHandle): Promise<ClobCredentials> {
    return fakeCreds(handle.signerAddress);
  }

  async redeemable(_handle: AccountHandle, conditionIds: readonly string[]): Promise<Set<string>> {
    return new Set(conditionIds.filter((id) => this.wallets.resolution(id) !== undefined));
  }

  /** Instant redeem: no transaction; the payout is what the wallet store paid. */
  async redeem(
    handle: AccountHandle,
    markets: readonly RedeemMarket[],
    onSubmitted: (txId: string) => void,
  ): Promise<RedeemOutcome> {
    const unresolved = markets.find((m) => !this.wallets.resolution(m.conditionId));
    if (unresolved) throw new Error(`market ${unresolved.conditionId} is not resolved`);
    onSubmitted(`sim-${randomUUID()}`);
    let payout = 0n;
    for (const m of markets) payout += this.wallets.redeem(handle.walletAddress, m.conditionId);
    return { txHash: null, payout };
  }

  /** Nothing is ever in flight in the sim (the redeem is instant). */
  async redeemWait(_handle: AccountHandle, _txId: string): Promise<RedeemOutcome> {
    return { txHash: null, payout: null };
  }

  async tokenBalances(handle: AccountHandle, tokenIds: readonly string[]): Promise<Map<string, bigint>> {
    return new Map(tokenIds.map((id) => [id, this.wallets.shares(handle.walletAddress, id)]));
  }
}
