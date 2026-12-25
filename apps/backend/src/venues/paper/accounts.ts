import { getAddress } from "viem";
import type { SimApiKey } from "../sim/wallets.js";
import type { SimExchangeCore } from "../sim/exchange/core.js";
import type { Address, RedeemMarket, RedeemOutcome, VenuePosition } from "../types.js";
import type { CommitQueue } from "./commit-queue.js";
import type { RowSerializer } from "./store.js";
import { PaperVenueError, type PaperBalances, type PaperKey, type PaperLedgerResult, type PaperOp } from "./types.js";

/**
 * Wallet side of the paper venue: the RPCs the engine calls instead of on-chain actions.
 *
 * Money operations are idempotent by `opId` (`paper_ledger.op_id`): the stored result is returned for the same
 * `requestHash`, `conflict` for another one — from memory, else from Postgres (after a restart). Operations of one
 * `opId` run one at a time. Every check runs synchronously right before the mutation (after the last `await`), so
 * a withdraw is atomic against concurrent fills and orders. A result is returned only after its change-set
 * committed; a failed withdraw (`insufficient`) is not recorded.
 */

export interface PaperAccountsOptions {
  core: SimExchangeCore;
  serializer: RowSerializer;
  queue: CommitQueue;
  /** address (checksummed) → account id: the loaded wallets; new ones are added here. */
  accounts: Map<string, string | null>;
  /** Closed wallets, lower-case addresses. */
  closed: Set<string>;
  lookupOp(opId: string): Promise<{ requestHash: string | null; result: PaperLedgerResult | null } | null>;
  accountExists(accountId: string): Promise<boolean>;
  now?: () => number;
  /** Idempotency results kept in memory (default 10 000). */
  cacheSize?: number;
}

type Stored = { requestHash: string | null; result: PaperLedgerResult | null };

export class PaperAccounts {
  private readonly cache = new Map<string, Stored>();
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(private readonly o: PaperAccountsOptions) {}

  private get wallets() {
    return this.o.core.wallets;
  }

  /** The live (not closed) wallet or `unknown_wallet`. */
  private live(address: Address): Address {
    const w = this.wallets.peek(address);
    if (!w || this.o.closed.has(address.toLowerCase()))
      throw new PaperVenueError("unknown_wallet", `no paper wallet ${address}`);
    return w.address;
  }

  registerKey(key: PaperKey): void {
    const wallet = this.live(key.wallet);
    const owner = this.o.accounts.get(wallet);
    if (owner && owner !== key.accountId)
      throw new PaperVenueError("invalid", `wallet ${wallet} belongs to another account`);
    const cur = this.wallets.byApiKey(key.apiKey);
    if (cur && cur.wallet !== wallet) throw new PaperVenueError("invalid", "API key registered for another wallet");
    this.wallets.registerKey(
      { apiKey: key.apiKey, secret: key.secret, passphrase: key.passphrase },
      key.signer,
      wallet,
    );
  }

  createWallet(
    op: PaperOp,
    w: { accountId: string; wallet: Address; initialCash: bigint },
  ): Promise<PaperLedgerResult> {
    return this.idempotent(op, async () => {
      if (w.initialCash < 0n) throw new PaperVenueError("invalid", "initial cash must not be negative");
      let address: Address;
      try {
        address = getAddress(w.wallet);
      } catch {
        throw new PaperVenueError("invalid", `not an address: ${w.wallet}`);
      }
      this.checkNew(address, w.accountId);
      if (!(await this.o.accountExists(w.accountId))) throw new PaperVenueError("invalid", `no account ${w.accountId}`);
      this.checkNew(address, w.accountId);
      this.o.accounts.set(address, w.accountId);
      return () => void this.wallets.create(address, w.initialCash);
    });
  }

  deposit(op: PaperOp, wallet: Address, amount: bigint): Promise<PaperLedgerResult> {
    return this.idempotent(op, () => {
      if (amount <= 0n) throw new PaperVenueError("invalid", "amount must be positive");
      this.live(wallet);
      return () => {
        const a = this.live(wallet);
        this.o.core.deposit(a, amount);
      };
    });
  }

  withdraw(op: PaperOp, wallet: Address, amount: bigint): Promise<PaperLedgerResult> {
    return this.idempotent(op, () => {
      if (amount <= 0n) throw new PaperVenueError("invalid", "amount must be positive");
      this.live(wallet);
      return () => {
        const a = this.live(wallet);
        if (!this.o.core.withdraw(a, amount)) {
          throw new PaperVenueError("insufficient", `withdrawable ${this.o.core.withdrawable(a)} < ${amount}`);
        }
      };
    });
  }

  /**
   * Cancels the wallet's live and delayed orders, drops its keys (their user-channel connections are closed, REST
   * stops authenticating them) and closes it (idempotent).
   */
  async closeWallet(wallet: Address): Promise<void> {
    const w = this.wallets.peek(wallet);
    if (!w) throw new PaperVenueError("unknown_wallet", `no paper wallet ${wallet}`);
    if (!this.o.closed.has(w.address.toLowerCase())) {
      const keys = this.wallets.keysOf(w.address);
      this.wallets.op("close", () => {
        for (const o of [...this.o.core.orders.values()]) {
          if (o.wallet !== w.address) continue;
          if (o.status === "DELAYED") this.o.core.cancelDelayed(o.id, "the wallet is closed");
          if (o.status !== "LIVE") continue;
          const key = keys.find((k) => k.apiKey === o.owner) ?? syntheticKey(o.owner, w.address);
          this.o.core.cancel(key, o.id);
        }
        for (const k of keys) this.wallets.dropKey(k.apiKey);
        this.o.closed.add(w.address.toLowerCase());
        this.o.queue.extra((s) => s.close(w.address, this.now()));
      });
    }
    await this.o.queue.drain();
  }

  async balances(wallet: Address): Promise<PaperBalances> {
    this.live(wallet);
    await this.o.queue.drain();
    const w = this.wallets.peek(this.live(wallet))!;
    return { cash: w.cash, pending: w.pending };
  }

  async positions(wallet: Address): Promise<VenuePosition[]> {
    const a = this.live(wallet);
    await this.o.queue.drain();
    return this.wallets.positions(a);
  }

  /** Resolved markets of `conditionIds` where the wallet holds shares that pay (payout > 0, or a voided market). */
  async redeemable(wallet: Address, conditionIds: readonly string[]): Promise<Set<string>> {
    const a = this.live(wallet);
    await this.o.queue.drain();
    return new Set(
      conditionIds.filter((c) => {
        const r = this.wallets.resolution(c);
        return (
          r !== undefined &&
          r.tokenIds.some((t, i) => this.wallets.shares(a, t) > 0n && (r.voided || (r.payouts[i] ?? 0n) > 0n))
        );
      }),
    );
  }

  async redeem(wallet: Address, markets: readonly RedeemMarket[]): Promise<RedeemOutcome> {
    const a = this.live(wallet);
    for (const m of markets) {
      if (!this.wallets.resolution(m.conditionId))
        throw new PaperVenueError("invalid", `market ${m.conditionId} is not resolved`);
    }
    const payout = this.wallets.op("redeem", () =>
      markets.reduce((sum, m) => sum + this.o.core.redeem(a, m.conditionId), 0n),
    );
    await this.o.queue.drain();
    return { txHash: null, payout };
  }

  async tokenBalances(wallet: Address, tokenIds: readonly string[]): Promise<Map<string, bigint>> {
    const a = this.live(wallet);
    await this.o.queue.drain();
    return new Map(tokenIds.map((t) => [t, this.wallets.shares(a, t)]));
  }

  /* ------------------------------------------------------------ internals */

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private checkNew(address: Address, accountId: string): void {
    if (this.wallets.peek(address) || this.o.accounts.has(address))
      throw new PaperVenueError("exists", `paper wallet ${address} exists`);
    for (const id of this.o.accounts.values())
      if (id === accountId) throw new PaperVenueError("exists", `account ${accountId} has a paper wallet`);
  }

  /**
   * Runs `prepare` (async checks) → the returned mutation (synchronously, capturing its ledger row) under the
   * operation id; replays return the stored result.
   */
  private idempotent(op: PaperOp, prepare: () => (() => void) | Promise<() => void>): Promise<PaperLedgerResult> {
    const prev = this.chains.get(op.opId) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(async () => {
        const stored = this.cache.get(op.opId) ?? (await this.o.lookupOp(op.opId));
        if (stored) {
          if (stored.requestHash !== op.requestHash)
            throw new PaperVenueError("conflict", `operation ${op.opId} was sent with another payload`);
          if (!stored.result) throw new PaperVenueError("conflict", `operation ${op.opId} has no stored result`);
          this.remember(op.opId, stored);
          return stored.result;
        }
        const mutate = await prepare();
        const ctx = { opId: op.opId, requestHash: op.requestHash } as {
          opId: string;
          requestHash: string;
          result?: PaperLedgerResult;
        };
        this.o.serializer.ledgerContext = ctx;
        try {
          mutate();
        } finally {
          this.o.serializer.ledgerContext = null;
        }
        if (!ctx.result) throw new Error(`paper ${op.opId}: the operation wrote no ledger row`);
        this.remember(op.opId, { requestHash: op.requestHash, result: ctx.result });
        await this.o.queue.drain();
        return ctx.result;
      });
    this.chains.set(op.opId, run);
    void run
      .finally(() => {
        if (this.chains.get(op.opId) === run) this.chains.delete(op.opId);
      })
      .catch(() => {});
    return run;
  }

  private remember(opId: string, s: Stored): void {
    this.cache.delete(opId);
    this.cache.set(opId, s);
    const max = this.o.cacheSize ?? 10_000;
    while (this.cache.size > max) this.cache.delete(this.cache.keys().next().value!);
  }
}

/** Cancels on behalf of a wallet whose key is gone (only `wallet` is checked by the core). */
function syntheticKey(apiKey: string, wallet: Address): SimApiKey {
  return { apiKey, secret: "", passphrase: "", signer: wallet, wallet };
}

/** Cancels every LIVE and DELAYED order of a market (closed at the venue). */
export function cancelMarketOrders(core: SimExchangeCore, conditionId: string): number {
  let n = 0;
  const c = conditionId.toLowerCase();
  core.wallets.op("market_closed", () => {
    for (const o of [...core.orders.values()]) {
      if (o.market.conditionId.toLowerCase() !== c) continue;
      if (o.status === "DELAYED" && core.cancelDelayed(o.id, "the market is closed")) n++;
      else if (o.status === "LIVE" && core.cancel(syntheticKey(o.owner, o.wallet), o.id) === null) n++;
    }
  });
  return n;
}
