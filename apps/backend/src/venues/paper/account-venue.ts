import { createHash } from "node:crypto";
import { getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { VenueError } from "../errors.js";
import type { VenueMetrics } from "../metrics.js";
import { L2Signer } from "../polymarket/auth.js";
import { ClobClient } from "../polymarket/clob.js";
import { HttpTransport, ServerClock } from "../transport.js";
import type {
  AccountCredentials,
  AccountHandle,
  AccountSecrets,
  AccountVenue,
  Address,
  ApprovalsState,
  ClobCredentials,
  HeartbeatReply,
  Hex,
  RedeemMarket,
  RedeemOutcome,
  StepCb,
  VenueBalances,
  VenuePosition,
  VerifyOutcome,
} from "../types.js";
import { PaperVenueError, type PaperKey, type PaperVenue } from "./types.js";

/**
 * Paper accounts as an `AccountVenue`: what the account service does with a live account, done
 * against the paper venue — RPC for balances / positions / redeem, HTTP to the paper origin for the heartbeat (the
 * dead-man switch of the paper venue, same chain as live). No approvals, never close-only, no Relayer. The wallet
 * is the signer's own address (EOA); CLOB credentials are derived locally from the key (`paperCreds`).
 */

const h = (s: string) => createHash("sha256").update(s).digest();

/** A new paper signing key (random secp256k1) and its address. */
export function newPaperKey(): { privateKey: Hex; address: Address } {
  const privateKey = generatePrivateKey();
  return { privateKey, address: privateKeyToAccount(privateKey).address };
}

/** L2 credentials of a paper key: deterministic (a re-derive gives the same), never a real venue credential. */
export function paperCreds(privateKey: Hex): ClobCredentials {
  const d = h(`astra-paper/clob\0${privateKey.toLowerCase()}`).toString("hex");
  return {
    apiKey: `${d.slice(0, 8)}-${d.slice(8, 12)}-4${d.slice(13, 16)}-a${d.slice(17, 20)}-${d.slice(20, 32)}`,
    secret: h(`astra-paper/secret\0${d}`).toString("base64url"),
    passphrase: h(`astra-paper/pass\0${d}`).toString("hex").slice(0, 32),
  };
}

/** The key the paper venue registers for an account. */
export function paperKeyOf(accountId: string, creds: AccountCredentials): PaperKey {
  return {
    accountId,
    ...creds.clobCreds,
    signer: getAddress(creds.signerAddress),
    wallet: getAddress(creds.walletAddress),
  };
}

const ALL_APPROVED: ApprovalsState = {
  collateral: { exchange: (1n << 256n) - 1n, negRiskExchange: (1n << 256n) - 1n },
  ctf: { exchange: true, negRiskExchange: true, ctfAdapter: true, negRiskAdapter: true },
  ok: true,
};

class PaperHandle implements AccountHandle {
  readonly #key: Hex;
  readonly l2: L2Signer;
  constructor(
    readonly accountId: string,
    readonly walletAddress: Address,
    readonly signerAddress: Address,
    creds: AccountCredentials,
  ) {
    this.#key = creds.privateKey;
    this.l2 = new L2Signer(signerAddress, creds.clobCreds);
  }
  get apiKey(): string {
    return this.l2.apiKey;
  }
  key(): Hex {
    return this.#key;
  }
  toJSON(): { accountId: string; walletAddress: Address } {
    return { accountId: this.accountId, walletAddress: this.walletAddress };
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `PaperAccount(${this.accountId}, ${this.walletAddress})`;
  }
}

/** A paper venue failure as the account service classifies it: unavailable → network (retried, 60 s → error). */
function venueErrorOf(err: unknown): unknown {
  if (err instanceof PaperVenueError) {
    if (err.code === "unavailable") return new VenueError("network", `Paper venue: ${err.message}`);
    return new VenueError("unknown", `Paper venue: ${err.message}`);
  }
  return err;
}

async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw venueErrorOf(err);
  }
}

export interface PaperAccountsOptions {
  venue: PaperVenue;
  metrics?: VenueMetrics;
}

export class PaperAccounts implements AccountVenue {
  readonly venue = "paper" as const;
  private client: { url: string; clob: ClobClient; transport: HttpTransport } | null = null;

  constructor(private readonly o: PaperAccountsOptions) {}

  /** CLOB client of the paper origin (created once it is bound; the URL is stable across worker restarts). */
  private clob(): ClobClient {
    const origin = this.o.venue.origin;
    if (!origin) throw new VenueError("network", "Paper venue is not running");
    if (this.client?.url !== origin.clobUrl) {
      void this.client?.transport.close();
      const transport = new HttpTransport({
        origin: origin.clobUrl,
        service: "paper",
        connections: 1,
        ...(this.o.metrics ? { metrics: this.o.metrics } : {}),
      });
      this.client = { url: origin.clobUrl, transport, clob: new ClobClient({ transport, clock: new ServerClock() }) };
    }
    return this.client.clob;
  }

  private h(handle: AccountHandle): PaperHandle {
    if (!(handle instanceof PaperHandle)) throw new Error("not a paper account handle");
    return handle;
  }

  async verifyAccount(_input: AccountSecrets, onStep: StepCb): Promise<VerifyOutcome> {
    const error = "Paper accounts have no credentials to test";
    onStep("signer", "error", error);
    return { ok: false, failedStep: "signer", error };
  }

  open(accountId: string, creds: AccountCredentials): AccountHandle {
    return new PaperHandle(accountId, getAddress(creds.walletAddress), getAddress(creds.signerAddress), creds);
  }

  close(): void {}

  /** On-chain view like the sim: unconfirmed trade cash excluded (the engine adds it back from its own trades). */
  async balances(handle: AccountHandle): Promise<VenueBalances> {
    const b = await call(() => this.o.venue.balances(handle.walletAddress));
    return { cash: b.cash - b.pending };
  }

  positions(handle: AccountHandle): Promise<VenuePosition[]> {
    return call(() => this.o.venue.positions(handle.walletAddress));
  }

  async approvals(): Promise<ApprovalsState> {
    return ALL_APPROVED;
  }

  async closedOnly(): Promise<boolean> {
    return false;
  }

  async setupApprovals(): Promise<void> {}

  heartbeat(handle: AccountHandle, heartbeatId: string): Promise<HeartbeatReply> {
    return this.clob().heartbeat(this.h(handle).l2, heartbeatId);
  }

  async deriveCreds(handle: AccountHandle): Promise<ClobCredentials> {
    return paperCreds(this.h(handle).key());
  }

  redeemable(handle: AccountHandle, conditionIds: readonly string[]): Promise<Set<string>> {
    return call(() => this.o.venue.redeemable(handle.walletAddress, conditionIds));
  }

  /** Instant (ledger `redeem`): no transaction id, `txHash` null — the batch is confirmed at once. */
  redeem(handle: AccountHandle, markets: readonly RedeemMarket[]): Promise<RedeemOutcome> {
    return call(() => this.o.venue.redeem(handle.walletAddress, markets));
  }

  /** Nothing is ever in flight (the redeem is instant). */
  async redeemWait(): Promise<RedeemOutcome> {
    return { txHash: null, payout: null };
  }

  tokenBalances(handle: AccountHandle, tokenIds: readonly string[]): Promise<Map<string, bigint>> {
    return call(() => this.o.venue.tokenBalances(handle.walletAddress, tokenIds));
  }

  /** Closes the heartbeat connection (engine shutdown). */
  async shutdown(): Promise<void> {
    await this.client?.transport.close();
    this.client = null;
  }
}
