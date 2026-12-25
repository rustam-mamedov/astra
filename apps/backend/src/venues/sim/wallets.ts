import { divRound, mulDiv, ONE } from "@astra/shared";
import { getAddress } from "viem";
import type { Address, ClobCredentials, Hex, VenuePosition } from "../types.js";
import type { SimOrder, SimTrade } from "./exchange/core.js";

/**
 * Wallet state of the sim venue, shared by `SimAccounts` (balances, positions, approvals)
 * and the sim exchange (matching moves cash and shares). One store per engine process; everything is in
 * memory and starts from `SIM_INITIAL_CASH` per wallet.
 *
 * Cash has two views: `cash` is the exchange view (fills move it at once; the order checks use it),
 * `pending` is Σ cash deltas of trades not yet CONFIRMED. `balance()` = `cash − pending` is the on-chain view
 * `balances()` reports (the engine corrects it by the unconfirmed trades itself).
 *
 * Every mutation is reported to the `SimObserver` (no-op by default) so a persistent host (paper) can
 * commit one change-set per operation: `op(name, fn)` delimits the operation, changes outside an op are committed
 * one by one.
 *
 * The API-key registry maps a CLOB api key (the `owner` of orders) to its signer and wallet:
 * `SimAccounts` registers the credentials it issues, the exchange authenticates L2 requests against it.
 */

/** Market data a position carries (what the Data API would report next to it). */
export interface PositionMeta {
  conditionId: Hex;
  outcome: string;
  outcomeIndex: number;
  negRisk: boolean;
  slug: string | null;
  /** ISO date, as the Data API reports it. */
  endDate: string | null;
}

export interface SimPosition extends PositionMeta {
  tokenId: string;
  /** Shares, micros. */
  size: bigint;
  /** Cost basis of `size`, micros (fees excluded, like the Data API average price). */
  cost: bigint;
}

export interface SimWallet {
  readonly address: Address;
  /** Exchange view, micros. */
  cash: bigint;
  /** Σ cash deltas of MATCHED / MINED / RETRYING trades, micros (signed). */
  pending: bigint;
  approvalsOk: boolean;
  readonly positions: Map<string, SimPosition>;
}

export interface SimApiKey extends ClobCredentials {
  signer: Address;
  wallet: Address;
}

/** A resolved market: `payouts[i]` is the value of one share of `tokenIds[i]` (1/0, 0.5/0.5), micros. */
export interface SimResolution {
  conditionId: Hex;
  tokenIds: string[];
  payouts: bigint[];
  /** Voided market (pays out evenly). */
  voided: boolean;
}

export type SimLedgerKind = "init" | "deposit" | "withdraw" | "redeem";

/**
 * One state change. Objects are the live ones (the observer serializes them when the operation commits); `claim`
 * carries its new value (0 = gone).
 */
export type SimChange =
  | { kind: "wallet"; wallet: SimWallet }
  | { kind: "position"; address: Address; position: SimPosition }
  | { kind: "order"; order: SimOrder }
  | { kind: "trade"; trade: SimTrade }
  | { kind: "claim"; address: Address; tokenId: string; bookSide: "BUY" | "SELL"; price: bigint; claimed: bigint }
  | { kind: "resolution"; resolution: SimResolution }
  | { kind: "ledger"; address: Address; ledger: SimLedgerKind; amount: bigint };

export interface SimObserver {
  /** Called synchronously for every state change. */
  change(c: SimChange): void;
  /** End of an operation: the changes since the previous commit form one change-set. */
  commit?(op: string): void;
}

const NO_OBSERVER: SimObserver = { change: () => {} };

export interface SimWalletsSnapshot {
  wallets: { address: Address; cash: bigint; pending: bigint; approvalsOk: boolean; positions: SimPosition[] }[];
  resolutions: SimResolution[];
}

export class SimWallets {
  private readonly wallets = new Map<string, SimWallet>();
  private readonly keys = new Map<string, SimApiKey>();
  private readonly dropListeners = new Set<(key: SimApiKey) => void>();
  private readonly resolutions = new Map<string, SimResolution>();
  private depth = 0;
  /** Current price of a token for `curPrice` / `currentValue` (the exchange plugs in its book mid). */
  priceOf: (tokenId: string) => bigint | null = () => null;
  observer: SimObserver = NO_OBSERVER;

  /**
   * `initialCash`: what a wallet gets on first use (`wallet()`); paper `create`s its wallets explicitly and passes
   * `autoCreate: false` (an unknown address is an error, never a new wallet).
   */
  constructor(
    readonly initialCash: bigint,
    private readonly opts: { autoCreate?: boolean } = {},
  ) {}

  /** Inside an `op` (its changes are not committed yet). */
  get inOp(): boolean {
    return this.depth > 0;
  }

  /** Runs `fn` as one operation: its changes are committed together. Nested ops join the outer one. */
  op<T>(name: string, fn: () => T): T {
    this.depth++;
    try {
      return fn();
    } finally {
      if (--this.depth === 0) this.observer.commit?.(name);
    }
  }

  /** Reports a change; outside an op it is committed alone. */
  emit(c: SimChange): void {
    this.observer.change(c);
    if (this.depth === 0) this.observer.commit?.(c.kind);
  }

  /** The wallet, created with the initial cash on first use. */
  wallet(address: Address, approvalsOk = true): SimWallet {
    const w = this.peek(address);
    if (w) return w;
    if (this.opts.autoCreate === false) throw new Error(`unknown wallet ${address}`);
    return this.create(address, this.initialCash, approvalsOk);
  }

  /** A new wallet with `cash` (ledger `init`). */
  create(address: Address, cash: bigint, approvalsOk = true): SimWallet {
    const w: SimWallet = { address: getAddress(address), cash, pending: 0n, approvalsOk, positions: new Map() };
    this.wallets.set(address.toLowerCase(), w);
    this.op("create", () => {
      this.emit({ kind: "wallet", wallet: w });
      this.emit({ kind: "ledger", address: w.address, ledger: "init", amount: cash });
    });
    return w;
  }

  peek(address: Address): SimWallet | undefined {
    return this.wallets.get(address.toLowerCase());
  }

  /** On-chain view of the cash: `cash − pending`. */
  balance(address: Address): bigint {
    const w = this.wallet(address);
    return w.cash - w.pending;
  }

  setApprovals(address: Address, ok: boolean): void {
    const w = this.wallet(address);
    if (w.approvalsOk === ok) return;
    w.approvalsOk = ok;
    this.emit({ kind: "wallet", wallet: w });
  }

  /** Top-up (paper): credited to both views at once. */
  deposit(address: Address, amount: bigint): void {
    const w = this.wallet(address);
    this.op("deposit", () => {
      w.cash += amount;
      this.emit({ kind: "wallet", wallet: w });
      this.emit({ kind: "ledger", address: w.address, ledger: "deposit", amount });
    });
  }

  /** Withdrawal (paper); the caller checked `min(cash, cash − pending) − reserved ≥ amount`. */
  withdraw(address: Address, amount: bigint): void {
    const w = this.wallet(address);
    this.op("withdraw", () => {
      w.cash -= amount;
      this.emit({ kind: "wallet", wallet: w });
      this.emit({ kind: "ledger", address: w.address, ledger: "withdraw", amount });
    });
  }

  registerKey(creds: ClobCredentials, signer: Address, wallet: Address): void {
    this.keys.set(creds.apiKey, {
      apiKey: creds.apiKey,
      secret: creds.secret,
      passphrase: creds.passphrase,
      signer: getAddress(signer),
      wallet: getAddress(wallet),
    });
  }

  byApiKey(apiKey: string): SimApiKey | undefined {
    return this.keys.get(apiKey);
  }

  /** Drops an API key (paper account deleted); the exchange closes its user-channel connections. */
  dropKey(apiKey: string): void {
    const k = this.keys.get(apiKey);
    if (!k) return;
    this.keys.delete(apiKey);
    for (const fn of this.dropListeners) fn(k);
  }

  /** Called for every dropped key; returns the unsubscribe. */
  onKeyDropped(fn: (key: SimApiKey) => void): () => void {
    this.dropListeners.add(fn);
    return () => this.dropListeners.delete(fn);
  }

  /** API keys registered for the wallet. */
  keysOf(address: Address): SimApiKey[] {
    return [...this.keys.values()].filter((k) => k.wallet.toLowerCase() === address.toLowerCase());
  }

  /** Every wallet (paper: the set to persist / report). */
  all(): SimWallet[] {
    return [...this.wallets.values()];
  }

  /** Shares of `tokenId` held by the wallet. */
  shares(address: Address, tokenId: string): bigint {
    return this.peek(address)?.positions.get(tokenId)?.size ?? 0n;
  }

  /** Cost basis of `shares` of the position (pro rata), for a sale. */
  basisOf(address: Address, tokenId: string, shares: bigint): bigint {
    const p = this.peek(address)?.positions.get(tokenId);
    if (!p || p.size <= 0n) return 0n;
    return shares >= p.size ? p.cost : mulDiv(p.cost, shares, p.size, "halfEven");
  }

  /**
   * Applies signed deltas of a fill: shares, cost basis and cash (notional and fee); `pending` moves by the same
   * cash until the trade settles (`settle`). A FAILED trade is reversed with the negated deltas.
   */
  apply(
    address: Address,
    tokenId: string,
    meta: PositionMeta,
    d: { shares: bigint; cost: bigint; cash: bigint },
    pending = true,
  ): void {
    const w = this.wallet(address);
    w.cash += d.cash;
    if (pending) w.pending += d.cash;
    let p = w.positions.get(tokenId);
    if (!p) w.positions.set(tokenId, (p = { ...meta, tokenId, size: 0n, cost: 0n }));
    p.size += d.shares;
    p.cost += d.cost;
    if (p.size <= 0n) p.cost = 0n;
    this.emit({ kind: "wallet", wallet: w });
    this.emit({ kind: "position", address: w.address, position: p });
  }

  /** A trade's cash delta left `pending` (CONFIRMED or FAILED). */
  settle(address: Address, cash: bigint): void {
    const w = this.wallet(address);
    w.pending -= cash;
    this.emit({ kind: "wallet", wallet: w });
  }

  resolve(r: SimResolution): void {
    this.resolutions.set(r.conditionId.toLowerCase(), r);
    this.emit({ kind: "resolution", resolution: r });
  }

  resolution(conditionId: string): SimResolution | undefined {
    return this.resolutions.get(conditionId.toLowerCase());
  }

  /** Payout of one share of the token of a resolved market, micros. */
  payoutOf(r: SimResolution, tokenId: string): bigint {
    const i = r.tokenIds.indexOf(tokenId);
    return i < 0 ? 0n : (r.payouts[i] ?? 0n);
  }

  /**
   * Redeems every position of a resolved market: each share pays its token's payout (floored to the
   * micro); cash is credited at once. Returns the payout (0 when nothing to redeem).
   */
  redeem(address: Address, conditionId: string): bigint {
    const r = this.resolution(conditionId);
    const w = this.peek(address);
    if (!r || !w) return 0n;
    return this.op("redeem", () => {
      let payout = 0n;
      for (const tokenId of r.tokenIds) {
        const p = w.positions.get(tokenId);
        if (!p) continue;
        payout += mulDiv(p.size > 0n ? p.size : 0n, this.payoutOf(r, tokenId), ONE, "floor");
        w.positions.delete(tokenId);
        p.size = 0n;
        p.cost = 0n;
        this.emit({ kind: "position", address: w.address, position: p });
      }
      w.cash += payout;
      this.emit({ kind: "wallet", wallet: w });
      if (payout > 0n) this.emit({ kind: "ledger", address: w.address, ledger: "redeem", amount: payout });
      return payout;
    });
  }

  /** Data-API shaped positions of the wallet (non-zero sizes only). */
  positions(address: Address): VenuePosition[] {
    const w = this.peek(address);
    if (!w) return [];
    const out: VenuePosition[] = [];
    for (const p of w.positions.values()) {
      if (p.size <= 0n) continue;
      const r = this.resolution(p.conditionId);
      const cur = r
        ? this.payoutOf(r, p.tokenId)
        : (this.priceOf(p.tokenId) ?? divRound(p.cost * ONE, p.size, "halfEven"));
      out.push({
        assetId: p.tokenId,
        conditionId: p.conditionId,
        size: p.size,
        avgPrice: divRound(p.cost * ONE, p.size, "halfEven"),
        curPrice: cur,
        currentValue: mulDiv(p.size, cur, ONE, "halfEven"),
        outcome: p.outcome,
        outcomeIndex: p.outcomeIndex,
        redeemable: r !== undefined,
        negRisk: p.negRisk,
        slug: p.slug,
        endDate: p.endDate,
      });
    }
    return out;
  }

  snapshot(): SimWalletsSnapshot {
    return {
      wallets: [...this.wallets.values()].map((w) => ({
        address: w.address,
        cash: w.cash,
        pending: w.pending,
        approvalsOk: w.approvalsOk,
        positions: [...w.positions.values()].map((p) => ({ ...p })),
      })),
      resolutions: [...this.resolutions.values()].map((r) => ({
        ...r,
        tokenIds: [...r.tokenIds],
        payouts: [...r.payouts],
      })),
    };
  }

  /** Loads a snapshot (no changes are reported: it is the persisted state). */
  restore(s: SimWalletsSnapshot): void {
    for (const w of s.wallets) {
      this.wallets.set(w.address.toLowerCase(), {
        address: getAddress(w.address),
        cash: w.cash,
        pending: w.pending,
        approvalsOk: w.approvalsOk,
        positions: new Map(w.positions.map((p) => [p.tokenId, { ...p }])),
      });
    }
    for (const r of s.resolutions)
      this.resolutions.set(r.conditionId.toLowerCase(), { ...r, tokenIds: [...r.tokenIds], payouts: [...r.payouts] });
  }
}

/** Payout vector of a market won by `winner` (1 / 0). */
export function winnerPayouts(tokenIds: readonly string[], winner: string): bigint[] {
  return tokenIds.map((t) => (t === winner ? ONE : 0n));
}

/** Payout vector of a voided market: every token pays `1 / n` (0.5 / 0.5). */
export function voidPayouts(tokenIds: readonly string[]): bigint[] {
  return tokenIds.map(() => ONE / BigInt(tokenIds.length));
}
