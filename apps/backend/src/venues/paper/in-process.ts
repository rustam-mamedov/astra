import { getAddress } from "viem";
import {
  startSimExchange,
  type MarketDataFactory,
  type SimExchange,
  type SimExchangeOptions,
} from "../sim/exchange/index.js";
import { SimWallets, type SimApiKey, type SimWallet } from "../sim/wallets.js";
import type { Address, RedeemMarket, RedeemOutcome, VenueMarket, VenuePosition } from "../types.js";
import { PAPER_CONTRACTS } from "./domain.js";
import {
  PaperVenueError,
  type PaperBalances,
  type PaperKey,
  type PaperLedgerKind,
  type PaperLedgerResult,
  type PaperMarketParams,
  type PaperOp,
  type PaperOrigin,
  type PaperVenue,
  type PaperVenueEvents,
  type PaperVenueHealth,
  type RttCalibration,
} from "./types.js";

/**
 * `PaperVenue` in the engine's own thread: the sim exchange with `isolate` (wallets never match each
 * other, only the external book) under the paper EIP-712 domain, on loopback. No persistence and no latency model:
 * tests, `VENUE_MODE=sim` and the fallback until the worker host (`host.ts`) is selected by `createPaperVenue`.
 * Idempotency of money operations is kept in memory (lost on restart, like the wallets).
 */

export interface InProcessPaperVenueOptions {
  marketData: MarketDataFactory;
  /** Markets the engine has not `retain`ed yet (e.g. the catalog's Gamma). */
  lookupMarket?: (tokenId: string) => Promise<VenueMarket | null>;
  host?: string;
  /** 0 = any free port. */
  port?: number;
  mineMs?: number;
  confirmMs?: number;
  verifySignatures?: boolean;
  rateLimits?: SimExchangeOptions["rateLimits"];
  heartbeatWindowMs?: number;
  now?: () => number;
  onFill?: SimExchangeOptions["onFill"];
}

/** Wallets exist only through `createWallet`; a closed wallet's keys stop authenticating. */
class PaperWallets extends SimWallets {
  readonly closed = new Set<string>();
  readonly revoked = new Set<string>();

  constructor() {
    super(0n);
  }

  override wallet(address: Address, _approvalsOk = true): SimWallet {
    const w = this.peek(address);
    if (!w) throw new PaperVenueError("unknown_wallet", "Unknown paper wallet");
    return w;
  }

  override byApiKey(apiKey: string): SimApiKey | undefined {
    const k = super.byApiKey(apiKey);
    if (!k || this.revoked.has(apiKey) || this.closed.has(k.wallet.toLowerCase())) return undefined;
    return k;
  }
}

type Listeners = { [K in keyof PaperVenueEvents]: Set<PaperVenueEvents[K]> };

export class InProcessPaperVenue implements PaperVenue {
  private ex: SimExchange | null = null;
  private starting: Promise<void> | null = null;
  private stopped = false;
  private readonly wallets = new PaperWallets();
  /** `opId` → request hash and stored result. */
  private readonly ops = new Map<string, { hash: string; result: PaperLedgerResult }>();
  /** accountId → wallet. */
  private readonly accountWallets = new Map<string, string>();
  /** Lower-case wallet → api keys. */
  private readonly walletKeys = new Map<string, Set<string>>();
  private readonly params = new Map<string, PaperMarketParams>();
  private readonly refs = new Map<string, number>();
  private readonly listeners: Listeners = {
    suspended: new Set(),
    recovered: new Set(),
    down: new Set(),
    up: new Set(),
  };
  /** Last RTT calibration received (no latency model here; kept for tests). */
  calibration: RttCalibration | null = null;

  constructor(private readonly o: InProcessPaperVenueOptions) {}

  get origin(): PaperOrigin | null {
    return this.ex ? { clobUrl: this.ex.clobUrl, userWsUrl: this.ex.userWsUrl } : null;
  }

  /** The running sim exchange (tests: resolve markets, inspect the core). */
  get exchange(): SimExchange {
    if (!this.ex) throw new PaperVenueError("unavailable", "Paper venue is not started");
    return this.ex;
  }

  start(): Promise<void> {
    this.starting ??= (async () => {
      this.ex = await startSimExchange({
        wallets: this.wallets,
        marketData: this.o.marketData,
        lookupMarket: (tokenId) => this.lookup(tokenId),
        isolate: true,
        exchange: PAPER_CONTRACTS,
        host: this.o.host ?? "127.0.0.1",
        port: this.o.port ?? 0,
        ...(this.o.mineMs !== undefined ? { mineMs: this.o.mineMs } : {}),
        ...(this.o.confirmMs !== undefined ? { confirmMs: this.o.confirmMs } : {}),
        ...(this.o.verifySignatures !== undefined ? { verifySignatures: this.o.verifySignatures } : {}),
        ...(this.o.rateLimits !== undefined ? { rateLimits: this.o.rateLimits } : {}),
        ...(this.o.heartbeatWindowMs !== undefined ? { heartbeatWindowMs: this.o.heartbeatWindowMs } : {}),
        ...(this.o.now ? { now: this.o.now } : {}),
        ...(this.o.onFill ? { onFill: this.o.onFill } : {}),
      });
      for (const p of this.params.values()) this.apply(p);
      for (const cb of this.listeners.up) cb();
    })();
    return this.starting;
  }

  async ready(timeoutMs: number): Promise<boolean> {
    if (this.ex) return true;
    if (!this.starting) return false;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((r) => (timer = setTimeout(() => r(false), Math.max(0, timeoutMs))));
    try {
      return await Promise.race([
        this.starting.then(
          () => this.ex !== null,
          () => false,
        ),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private running(): SimExchange {
    if (!this.ex || this.stopped) throw new PaperVenueError("unavailable", "Paper venue is not running");
    return this.ex;
  }

  async registerKey(key: PaperKey): Promise<void> {
    this.running();
    const wallet = getAddress(key.wallet);
    this.wallets.revoked.delete(key.apiKey);
    this.wallets.registerKey(
      { apiKey: key.apiKey, secret: key.secret, passphrase: key.passphrase },
      key.signer,
      wallet,
    );
    const keys = this.walletKeys.get(wallet.toLowerCase()) ?? new Set<string>();
    keys.add(key.apiKey);
    this.walletKeys.set(wallet.toLowerCase(), keys);
  }

  /** Replays a stored operation, or runs `fn` and stores its result. */
  private once(op: PaperOp, fn: () => PaperLedgerResult): PaperLedgerResult {
    const prev = this.ops.get(op.opId);
    if (prev) {
      if (prev.hash !== op.requestHash)
        throw new PaperVenueError("conflict", "This Idempotency-Key was used with another request");
      return prev.result;
    }
    const result = fn();
    this.ops.set(op.opId, { hash: op.requestHash, result });
    return result;
  }

  private open(wallet: Address): SimWallet {
    const w = this.wallets.peek(wallet);
    if (!w || this.wallets.closed.has(wallet.toLowerCase()))
      throw new PaperVenueError("unknown_wallet", "Unknown paper wallet");
    return w;
  }

  private result(op: PaperOp, kind: PaperLedgerKind, amount: bigint, w: SimWallet): PaperLedgerResult {
    return { opId: op.opId, kind, amount, cash: w.cash, ts: (this.o.now ?? Date.now)() };
  }

  async createWallet(
    op: PaperOp,
    a: { accountId: string; wallet: Address; initialCash: bigint },
  ): Promise<PaperLedgerResult> {
    this.running();
    return this.once(op, () => {
      if (a.initialCash < 0n) throw new PaperVenueError("invalid", "Initial cash must not be negative");
      if (this.wallets.peek(a.wallet) || this.accountWallets.has(a.accountId))
        throw new PaperVenueError("exists", "The paper wallet exists already");
      const w = this.wallets.create(getAddress(a.wallet), a.initialCash);
      this.accountWallets.set(a.accountId, w.address.toLowerCase());
      return this.result(op, "init", a.initialCash, w);
    });
  }

  async deposit(op: PaperOp, wallet: Address, amount: bigint): Promise<PaperLedgerResult> {
    const ex = this.running();
    return this.once(op, () => {
      if (amount <= 0n) throw new PaperVenueError("invalid", "Amount must be positive");
      const w = this.open(wallet);
      ex.core.deposit(w.address, amount);
      return this.result(op, "deposit", amount, w);
    });
  }

  async withdraw(op: PaperOp, wallet: Address, amount: bigint): Promise<PaperLedgerResult> {
    const ex = this.running();
    return this.once(op, () => {
      if (amount <= 0n) throw new PaperVenueError("invalid", "Amount must be positive");
      const w = this.open(wallet);
      if (!ex.core.withdraw(w.address, amount))
        throw new PaperVenueError("insufficient", "Only unallocated funds can be withdrawn");
      return this.result(op, "withdraw", amount, w);
    });
  }

  async closeWallet(wallet: Address): Promise<void> {
    const ex = this.running();
    const lower = wallet.toLowerCase();
    if (!this.wallets.peek(wallet) || this.wallets.closed.has(lower)) return;
    for (const key of this.walletKeys.get(lower) ?? []) {
      ex.core.cancelOwner(key);
      this.wallets.revoked.add(key);
    }
    this.walletKeys.delete(lower);
    this.wallets.closed.add(lower);
  }

  async balances(wallet: Address): Promise<PaperBalances> {
    this.running();
    const w = this.open(wallet);
    return { cash: w.cash, pending: w.pending };
  }

  async positions(wallet: Address): Promise<VenuePosition[]> {
    this.running();
    this.open(wallet);
    return this.wallets.positions(wallet);
  }

  async redeemable(wallet: Address, conditionIds: readonly string[]): Promise<Set<string>> {
    this.running();
    this.open(wallet);
    return new Set(conditionIds.filter((id) => this.wallets.resolution(id) !== undefined));
  }

  async redeem(wallet: Address, markets: readonly RedeemMarket[]): Promise<RedeemOutcome> {
    const ex = this.running();
    const w = this.open(wallet);
    const unresolved = markets.find((m) => !this.wallets.resolution(m.conditionId));
    if (unresolved) throw new PaperVenueError("invalid", `market ${unresolved.conditionId} is not resolved`);
    let payout = 0n;
    for (const m of markets) payout += ex.core.redeem(w.address, m.conditionId);
    return { txHash: null, payout };
  }

  async tokenBalances(wallet: Address, tokenIds: readonly string[]): Promise<Map<string, bigint>> {
    this.running();
    this.open(wallet);
    return new Map(tokenIds.map((id) => [id, this.wallets.shares(wallet, id)]));
  }

  /* ------------------------------------------------------------ market parameters */

  /** A retained market answers the core's lookup with the engine's parameters (taker delay included). */
  private async lookup(tokenId: string): Promise<VenueMarket | null> {
    for (const p of this.params.values()) {
      if (p.market.tokens.some((t) => t.tokenId === tokenId))
        return { ...p.market, takerDelay: p.takerDelay } as VenueMarket;
    }
    const m = (await this.o.lookupMarket?.(tokenId)) ?? null;
    if (!m) return null;
    const p = this.params.get(m.conditionId.toLowerCase());
    return p ? ({ ...m, takerDelay: p.takerDelay } as VenueMarket) : m;
  }

  /** Updates a market the core knows already (the core reads `takerDelay` at match time). */
  private apply(p: PaperMarketParams): void {
    const sm = this.ex?.core.marketById(p.market.conditionId);
    if (sm) sm.takerDelay = p.takerDelay ? { ...p.takerDelay } : null;
  }

  retain(params: readonly PaperMarketParams[]): void {
    for (const p of params) {
      const id = p.market.conditionId.toLowerCase();
      this.refs.set(id, (this.refs.get(id) ?? 0) + 1);
      this.params.set(id, p);
      this.apply(p);
    }
  }

  release(conditionIds: readonly string[]): void {
    for (const c of conditionIds) {
      const id = c.toLowerCase();
      const n = (this.refs.get(id) ?? 0) - 1;
      // The parameters stay: an order of the market may still rest (the core keeps the market).
      if (n <= 0) this.refs.delete(id);
      else this.refs.set(id, n);
    }
  }

  marketParams(params: readonly PaperMarketParams[]): void {
    for (const p of params) {
      const id = p.market.conditionId.toLowerCase();
      if (!this.params.has(id) && !this.ex?.core.marketById(id)) continue;
      this.params.set(id, p);
      this.apply(p);
    }
  }

  /** Retained markets (tests). */
  retained(): string[] {
    return [...this.refs.keys()];
  }

  rttCalibration(snapshot: RttCalibration): void {
    this.calibration = snapshot;
  }

  health(): PaperVenueHealth {
    return { up: this.ex !== null && !this.stopped, restarts: 0 };
  }

  on<K extends keyof PaperVenueEvents>(event: K, cb: PaperVenueEvents[K]): () => void {
    const set = this.listeners[event] as Set<PaperVenueEvents[K]>;
    set.add(cb);
    return () => set.delete(cb);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.starting?.catch(() => {});
    const ex = this.ex;
    if (!ex) return;
    for (const cb of this.listeners.down) cb();
    await ex.close();
  }
}
