/**
 * Account reconciliation and the journal orphans of a restart (DEC-035).
 *
 * Runs per open account at start-up (before the bots resume), after a reconnect of the user WS and every
 * `RECONCILE_INTERVAL_MS`; requests for an account are coalesced (one run in flight, one queued).
 *
 * 0. Journal orphans (signed, maybe posted, no `orders` row): `GET /data/order/{hash}`; a known one is restored with
 *    its attribution.
 * 1. `GET /data/orders` against the local live orders: a venue order of our API key unknown locally is an ERROR
 *    (never cancelled automatically); a foreign one is manual trading (unattributed). A local order the venue
 *    does not list is asked by hash (`GET /data/order`) and gets its final status; orders sent < 10 s ago, orders not
 *    sent yet and `unknown` ones (the router has its own procedure for them) are skipped except at start-up.
 *    An order of our API key unknown locally can be one whose id was lost with its worker: it is claimed by `claim`.
 * 2. `GET /data/trades?after=T`, `T` = max(ts) of the account's persisted fills − 10 min (the account's creation when
 *    none). The persisted fills since `T` are seeded into the router first, so a replay books only missing fills.
 * 3. Data API positions against Σ open bot positions per token: bots holding more than the account is a WARN in the
 *    affected bots' logs and a notification, once the same token disagrees in two consecutive runs (the Data API
 *    lags a fresh fill); nothing is corrected automatically.
 * 4. An `account_reconciliations` row; a run with discrepancies is logged INFO (`SYSTEM`) to the account's bots.
 */
import type { Logger } from "pino";
import { shortErrorText } from "../../common/errors.js";
import { withTimeout } from "../../common/timeout.js";
import type { OrderType, VenueOrder, VenuePosition, VenueTrade } from "../../venues/types.js";
import type { Scheduler, TimerHandle } from "../core/clock.js";
import type { JournalEntry } from "../execution/journal.js";
import type { EngineOrder, MarketRuntime, PositionState } from "../model.js";
import type { TradingCore } from "./core.js";
import type { TradeRecord } from "./dto.js";
import { fmtShares, shortHash } from "./format.js";
import type { SeedBooked } from "./trades.js";
import type { BotRuntime } from "./runtime.js";

/** Orders sent less than this ago are not asked by hash (the ack / user WS may still be on its way). */
export const RECONCILE_RECENT_MS = 10_000;
/** `T` = the last persisted fill minus this. */
export const RECONCILE_TRADES_LOOKBACK_MS = 10 * 60_000;
/** The venue's clock may be this far behind ours when an order is recognised by its creation time. */
export const LOST_CLOCK_SKEW_MS = 10_000;
/** One account's start-up reconciliation gives up after this (its running bots go to error). */
export const RECONCILE_STARTUP_TIMEOUT_MS = 60_000;
/** Position differences below this are rounding (fee shares, Data API decimals). */
export const POSITION_TOLERANCE = 10_000n;

export type ReconcileTrigger = "startup" | "ws_reconnect" | "periodic";

export interface ReconcileVenue {
  openOrders(accountId: string): Promise<VenueOrder[]>;
  order(accountId: string, orderHash: string): Promise<VenueOrder | null>;
  /** `after`: unix seconds. */
  trades(accountId: string, after: number): Promise<VenueTrade[]>;
  positions(accountId: string): Promise<VenuePosition[]>;
}

/** A persisted fill since `T`: bot fills carry the record; `botId === null` = unattributed. */
export interface StoredFill {
  tradeId: string;
  exchangeOrderId: string;
  rec: TradeRecord | null;
}

export interface ReconcileStore {
  /** `T` (ms, never later than `notAfter`) and the account's persisted fills since `T`. */
  fillsSince(accountId: string, notAfter?: number): Promise<{ afterMs: number; fills: StoredFill[] }>;
  /** Positions by id (closed ones a pending settlement may reopen). */
  positions(ids: string[]): Promise<PositionState[]>;
}

export interface ReconcilerDeps {
  core: TradingCore;
  catalog: { ensure(marketId: string): Promise<MarketRuntime>; get(marketId: string): MarketRuntime | undefined };
  venue: ReconcileVenue;
  store: ReconcileStore;
  /** Accounts the venue side is open for. */
  isOpen(accountId: string): boolean;
  openAccounts(): string[];
  /**
   * Resolves once the account's events already queued in the paper lane have run (a paper account's
   * `onSigned` / results / user WS events wait there) — so an order the venue lists already has its local hash.
   */
  settle?(accountId: string): Promise<void>;
  scheduler: Scheduler;
  log: Logger;
  intervalMs: number;
}

export interface ReconcileSummary {
  trigger: ReconcileTrigger;
  venueOpenOrders: number;
  localLiveOrders: number;
  restored: number;
  finalized: number;
  unattributedOrders: string[];
  tradesSeen: number;
  fillsBooked: number;
  /** Confirmed (two consecutive runs); a first disagreement is only counted in `positionsUnconfirmed`. */
  positionMismatches: { tokenId: string; bots: string; account: string }[];
  positionsUnconfirmed: number;
  durationMs: number;
}

export class Reconciler {
  private readonly inflight = new Map<string, Promise<ReconcileSummary | null>>();
  private readonly inflightTrigger = new Map<string, ReconcileTrigger>();
  private readonly again = new Map<string, ReconcileTrigger>();
  /** Tokens that disagreed in the previous run, per account. */
  private readonly mismatched = new Map<string, Set<string>>();
  /** Confirmed mismatches already reported, per account; reported again only after the token agreed in between. */
  private readonly mismatchReported = new Map<string, Set<string>>();
  /**
   * The latest `T` per account that still covers every trade not checked yet; a run that got through the trades moves
   * it to its own start minus the lookback. The last persisted fill alone is not enough: a fill booked live right after
   * an outage would move `T` past the trades missed during it.
   */
  private readonly unchecked = new Map<string, number>();
  /** Journal entries without an `orders` row (start-up), by order hash. */
  private orphans = new Map<string, JournalEntry>();
  /** Venue orders of our key already reported as unattributed. */
  private readonly reported = new Set<string>();
  /** Searches for orders without an id in flight, per account. */
  private readonly searches = new Map<string, Promise<void>>();
  private timer: TimerHandle | undefined;
  private started = false;

  constructor(private readonly d: ReconcilerDeps) {}

  setOrphans(orphans: Map<string, JournalEntry>): void {
    this.orphans = orphans;
  }

  /** The persisted fills of every account seeded before the user WS delivers anything (restart). */
  async prime(accountIds: readonly string[]): Promise<void> {
    await Promise.all(accountIds.map((id) => this.seed(id)));
  }

  /**
   * Start-up: every open account (`only` filters them); a failed one sends its running bots to error.
   * The orphans of the accounts left out (paper ones) wait for `recoverAccount`.
   */
  async startup(only: (accountId: string) => boolean = () => true): Promise<void> {
    const ids = this.d.openAccounts().filter(only);
    await Promise.all(ids.map((accountId) => this.startupRun(accountId)));
    this.dropOrphans(new Set(ids));
  }

  /**
   * A start-up run for one account outside the engine start — a paper account opened late, or the
   * paper venue's worker recovered (`listenAt`: only orders submitted before it are finalized by hash, later ones
   * are still on their way). Waits for a run in flight first. `quiet`: a failed run leaves the bots and the orphans
   * alone (the caller retries: the venue may be going down again); resolves whether the run succeeded.
   */
  async recoverAccount(accountId: string, listenAt?: number, opts: { quiet?: boolean } = {}): Promise<boolean> {
    await this.inflight.get(accountId)?.catch(() => null);
    const ok = await this.startupRun(accountId, listenAt, opts.quiet === true);
    if (ok || !opts.quiet) this.dropOrphans(new Set([accountId]));
    return ok;
  }

  private async startupRun(accountId: string, listenAt?: number, quiet = false): Promise<boolean> {
    try {
      await withTimeout(
        this.run(accountId, "startup", listenAt === undefined ? {} : { listenAt }),
        RECONCILE_STARTUP_TIMEOUT_MS,
      );
      return true;
    } catch (err) {
      if (quiet) {
        this.d.log.warn(
          { accountId, err: err instanceof Error ? err.message : String(err) },
          "recovery reconciliation failed; retrying",
        );
        return false;
      }
      this.d.log.error(
        { accountId, err: err instanceof Error ? err.message : String(err) },
        "start-up reconciliation failed",
      );
      const msg = shortErrorText(err);
      for (const rt of this.d.core.bots.values()) {
        if (rt.state.accountId !== accountId || rt.state.archived || rt.state.status !== "running") continue;
        this.d.core.errorBot(rt, `Reconciliation with the exchange failed after restart: ${msg}`, "SYSTEM");
      }
      return false;
    }
  }

  private dropOrphans(accountIds: ReadonlySet<string>): void {
    for (const [hash, e] of this.orphans) if (accountIds.has(e.accountId)) this.orphans.delete(hash);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.schedule();
  }

  stop(): void {
    this.started = false;
    this.d.scheduler.cancel(this.timer);
    this.timer = undefined;
  }

  /** Out-of-cycle run (user WS reconnect); coalesced with a run in flight. */
  request(accountId: string, trigger: ReconcileTrigger): void {
    if (!this.started) return;
    if (this.inflight.has(accountId)) {
      this.again.set(accountId, trigger);
      return;
    }
    void this.run(accountId, trigger).catch((err: unknown) =>
      this.d.log.warn(
        { accountId, trigger, err: err instanceof Error ? err.message : String(err) },
        "reconciliation failed",
      ),
    );
  }

  private schedule(): void {
    this.timer = this.d.scheduler.after(this.d.intervalMs, () => {
      if (!this.started) return;
      for (const id of this.d.openAccounts()) this.request(id, "periodic");
      this.schedule();
    });
  }

  /** One run (joined when one is in flight). `listenAt`: see `recoverAccount`. */
  run(
    accountId: string,
    trigger: ReconcileTrigger,
    opts: { listenAt?: number } = {},
  ): Promise<ReconcileSummary | null> {
    const cur = this.inflight.get(accountId);
    if (cur) {
      // A start-up run has steps of its own (0, 1b): it waits for a run of another kind instead of joining it.
      if (trigger !== "startup" || this.inflightTrigger.get(accountId) === "startup") return cur;
      return cur.catch(() => null).then(() => this.run(accountId, trigger, opts));
    }
    const p = this.reconcile(accountId, trigger, opts.listenAt).finally(() => {
      this.inflight.delete(accountId);
      this.inflightTrigger.delete(accountId);
      const next = this.again.get(accountId);
      this.again.delete(accountId);
      if (next && this.started) this.request(accountId, next);
    });
    this.inflight.set(accountId, p);
    this.inflightTrigger.set(accountId, trigger);
    return p;
  }

  private async reconcile(
    accountId: string,
    trigger: ReconcileTrigger,
    listenAt?: number,
  ): Promise<ReconcileSummary | null> {
    const d = this.d;
    if (!d.isOpen(accountId)) return null;
    const core = d.core;
    const router = core.router;
    const startup = trigger === "startup";
    const t0 = core.clock();
    const sum: ReconcileSummary = {
      trigger,
      venueOpenOrders: 0,
      localLiveOrders: 0,
      restored: 0,
      finalized: 0,
      unattributedOrders: [],
      tradesSeen: 0,
      fillsBooked: 0,
      positionMismatches: [],
      positionsUnconfirmed: 0,
      durationMs: 0,
    };

    /** Restored orders, closed orders and booked fills per bot: each bot's log hears only about its own. */
    const own = new Map<string, BotChanges>();
    const touch = (botId: string): BotChanges => {
      let c = own.get(botId);
      if (!c) own.set(botId, (c = { fillsBooked: 0, finalized: 0, restored: 0 }));
      return c;
    };

    // 0. Journal orphans of this account.
    if (startup) {
      for (const [hash, e] of this.orphans) {
        if (e.accountId !== accountId) continue;
        const v = await d.venue.order(accountId, hash);
        if (v && (await this.restore(e, v))) {
          sum.restored++;
          touch(e.botId).restored++;
        }
      }
    }

    /** Unattributed orders and position mismatches seen for the first time (known ones are not logged again). */
    let fresh = 0;

    // 1. Open orders.
    const open = await d.venue.openOrders(accountId);
    await d.settle?.(accountId);
    sum.venueOpenOrders = open.length;
    const apiKey = core.accounts.get(accountId)?.apiKey ?? "";
    const listed = new Set<string>();
    for (const v of open) {
      const hash = v.id.toLowerCase();
      listed.add(hash);
      const local = router.byExchangeId(hash);
      if (local) {
        router.reconcile(local.id, v);
        continue;
      }
      if (v.owner !== apiKey) continue;
      const claimed = this.claim(accountId, v);
      if (claimed) {
        sum.restored++;
        touch(claimed.botId).restored++;
        continue;
      }
      const e = this.orphans.get(hash);
      if (e && (await this.restore(e, v))) {
        sum.restored++;
        touch(e.botId).restored++;
        continue;
      }
      sum.unattributedOrders.push(hash);
      if (this.unattributed(accountId, v)) fresh++;
    }

    // 2. Trades since T (the persisted fills are seeded first: a replay books only what is missing).
    const afterMs = await this.seed(accountId);
    const trades = await d.venue.trades(accountId, Math.floor(afterMs / 1000));
    await d.settle?.(accountId);
    sum.tradesSeen = trades.length;
    for (const o of await this.claimTraded(accountId, trades)) {
      sum.restored++;
      touch(o.botId).restored++;
    }
    for (const tr of trades) {
      const keys = ourKeys(tr, (h) => router.byExchangeId(h) !== undefined);
      const unbooked = keys.filter((k) => !router.trades.isBooked(accountId, k.tradeId, k.orderId));
      router.trades.replay(accountId, tr);
      for (const k of unbooked) {
        if (!router.trades.isBooked(accountId, k.tradeId, k.orderId)) continue;
        sum.fillsBooked++;
        const o = router.byExchangeId(k.orderId);
        if (o) touch(o.botId).fillsBooked++;
      }
    }
    this.unchecked.set(accountId, t0 - RECONCILE_TRADES_LOOKBACK_MS);

    // 1b. Local live orders the venue does not list.
    const now = core.clock();
    const live = router.liveOf(accountId);
    sum.localLiveOrders = live.length;
    for (const o of live) {
      const hash = o.exchangeOrderId?.toLowerCase() ?? null;
      if (hash && listed.has(hash)) continue;
      if (!startup) {
        if (!hash || o.submittedAt === null || o.status === "unknown" || o.status === "pending_submit") continue;
        if (now - o.submittedAt < RECONCILE_RECENT_MS) continue;
      } else if (
        listenAt !== undefined &&
        (o.submittedAt === null ? !router.loadedUnsent(o.id) : o.submittedAt >= listenAt)
      ) {
        // Sent (or on its way) to the recovered venue — its answer / user WS event is still to come.
        continue;
      }
      const v = hash ? await d.venue.order(accountId, hash) : null;
      router.reconcile(o.id, v);
      if (isFinal(o)) {
        sum.finalized++;
        touch(o.botId).finalized++;
      }
    }

    // 3. Positions.
    const positions = await d.venue.positions(accountId);
    fresh += this.positions(accountId, positions, sum);

    // 4. Result.
    sum.durationMs = core.clock() - t0;
    core.enqueue({
      kind: "reconciliation",
      row: { id: core.id(), accountId, ts: core.clock(), summary: jsonSummary(sum) },
    });
    const discrepancies =
      sum.restored + sum.finalized + sum.fillsBooked + sum.unattributedOrders.length + sum.positionMismatches.length >
      0;
    if (!startup) {
      // Account-level findings (unattributed orders, position mismatches) go to every bot of the account, and only
      // when newly seen; a bot's own restored/closed orders and booked fills go to that bot only.
      const shared = fresh > 0 ? describeAccount(sum) : [];
      for (const rt of this.botsOf(accountId)) {
        const parts = [...describeOwn(own.get(rt.id)), ...shared];
        if (parts.length)
          core.log(rt.id, "INFO", "SYSTEM", `Reconciled with the exchange: ${parts.join(", ")}`, jsonSummary(sum));
      }
    }
    d.log[discrepancies ? "info" : "debug"]({ accountId, ...jsonSummary(sum) }, "account reconciled");
    return sum;
  }

  /**
   * Looks for the account's orders whose id was lost with their worker (`OrderRouter.lostOrders`) among its open orders
   * and trades. Resolves once both were read; what was found is an ordinary order from then on. Requests for an
   * account share one search.
   */
  findLost(accountId: string): Promise<void> {
    const cur = this.searches.get(accountId);
    if (cur) return cur;
    const p = this.search(accountId).finally(() => this.searches.delete(accountId));
    this.searches.set(accountId, p);
    return p;
  }

  private async search(accountId: string): Promise<void> {
    const d = this.d;
    if (!d.isOpen(accountId)) throw new Error("the account is not connected");
    const router = d.core.router;
    const oldest = router.lostOrders(accountId)[0];
    if (!oldest) return;
    // In this order: an order that matches in between is missing in the first list and present in the second.
    const open = await d.venue.openOrders(accountId);
    const trades = await d.venue.trades(accountId, Math.floor((oldest.createdAt - LOST_CLOCK_SKEW_MS) / 1000));
    await d.settle?.(accountId);
    const found = open.map((v) => this.claim(accountId, v)).filter((o) => o !== null);
    found.push(...(await this.claimTraded(accountId, trades)));
    const hashes = new Set(found.map((o) => o.exchangeOrderId));
    for (const tr of trades) if (ourKeys(tr, (h) => hashes.has(h)).length > 0) router.trades.replay(accountId, tr);
  }

  /**
   * A venue order of our API key that no local order has the id of, matched to one whose id was lost. The venue does not
   * echo our own order id, so everything both sides know must agree. When orders of several bots fit, nothing
   * is claimed: the order is reported as unattributed instead of being given to a random bot.
   */
  private claim(accountId: string, v: VenueOrder): EngineOrder | null {
    const { core } = this.d;
    const hash = v.id.toLowerCase();
    if (v.owner !== core.accounts.get(accountId)?.apiKey || core.router.byExchangeId(hash) || this.orphans.has(hash))
      return null;
    const fitting = core.router.lostOrders(accountId).filter((o) => fits(o, v));
    const o = fitting[0];
    if (!o || fitting.some((x) => x.botId !== o.botId)) return null;
    core.router.identify(o.id, v);
    return o;
  }

  /** `claim` for the orders that are no longer open but have trades. */
  private async claimTraded(accountId: string, trades: readonly VenueTrade[]): Promise<EngineOrder[]> {
    const { core, venue } = this.d;
    const router = core.router;
    const oldest = router.lostOrders(accountId)[0];
    if (!oldest) return [];
    const apiKey = core.accounts.get(accountId)?.apiKey;
    const hashes = new Set<string>();
    for (const tr of trades) {
      if (tr.matchTime < oldest.createdAt - LOST_CLOCK_SKEW_MS) continue;
      const own = new Set(tr.makerOrders.filter((m) => m.owner === apiKey).map((m) => m.orderId.toLowerCase()));
      if (tr.traderSide === "TAKER" && tr.owner === apiKey) own.add(tr.takerOrderId.toLowerCase());
      // A booked trade belongs to an order that is known, even if it is final and no longer in memory.
      for (const k of ourKeys(tr, (h) => own.has(h)))
        if (!router.trades.isBooked(accountId, k.tradeId, k.orderId)) hashes.add(k.orderId);
    }
    const found: EngineOrder[] = [];
    for (const hash of hashes) {
      if (router.byExchangeId(hash) || router.lostOrders(accountId).length === 0) continue;
      const v = await venue.order(accountId, hash);
      const o = v && this.claim(accountId, v);
      if (o) found.push(o);
    }
    return found;
  }

  /** Seeds the persisted fills since `T` into the router; returns `T`. */
  private async seed(accountId: string): Promise<number> {
    const core = this.d.core;
    const { afterMs, fills } = await this.d.store.fillsSince(accountId, this.unchecked.get(accountId));
    this.unchecked.set(accountId, afterMs);
    const open = new Map<string, PositionState>();
    for (const rt of core.bots.values()) {
      if (rt.state.accountId !== accountId) continue;
      for (const p of rt.state.positions.values()) open.set(p.id, p);
    }
    const missing = new Set<string>();
    for (const f of fills) {
      const pid = f.rec?.positionId;
      const unsettled = f.rec?.settlementStatus === "matched" || f.rec?.settlementStatus === "mined";
      if (pid && unsettled && !open.has(pid)) missing.add(pid);
    }
    const loaded = missing.size ? await this.d.store.positions([...missing]) : [];
    for (const p of loaded) open.set(p.id, p);
    const entries: SeedBooked[] = fills.map((f) => ({
      tradeId: f.tradeId,
      exchangeOrderId: f.exchangeOrderId,
      rec: f.rec,
      pos: f.rec?.positionId ? (open.get(f.rec.positionId) ?? null) : null,
    }));
    core.router.trades.seed(accountId, entries);
    return afterMs;
  }

  /** A journal orphan the venue knows, restored with its attribution. */
  private async restore(e: JournalEntry, v: VenueOrder): Promise<boolean> {
    const d = this.d;
    const rt = d.core.bots.get(e.botId);
    const hash = e.orderHash.toLowerCase();
    this.orphans.delete(hash);
    if (!rt || rt.state.accountId !== e.accountId) {
      d.log.error({ botId: e.botId, orderHash: hash }, "journal orphan of an unknown bot");
      return false;
    }
    let market: MarketRuntime;
    try {
      market = await d.catalog.ensure(v.market);
    } catch (err) {
      d.log.error({ orderHash: hash, err: String(err) }, "journal orphan: market load failed");
      return false;
    }
    const body = e.body as { order?: Record<string, unknown>; postOnly?: unknown };
    const tif: OrderType = v.orderType ?? "GTC";
    const type = tif === "FOK" || tif === "FAK" ? "MARKET" : "LIMIT";
    const marketBuy = type === "MARKET" && v.side === "BUY";
    const o: EngineOrder = {
      id: e.clientOrderId,
      clientSeq: rt.state.nextClientSeq++,
      botId: e.botId,
      accountId: e.accountId,
      marketId: market.id,
      tokenId: v.assetId,
      outcome: market.tokens.find((t) => t.tokenId === v.assetId)?.outcome ?? v.outcome ?? "",
      side: v.side,
      type,
      tif,
      postOnly: body.postOnly === true,
      price: v.price,
      size: marketBuy ? 0n : v.originalSize,
      amount: marketBuy ? bigintOf(body.order?.makerAmount) : null,
      negRisk: market.negRisk,
      tick: market.tick,
      closing: false,
      expiration: v.expiration,
      status: "reconciling",
      statusBeforeCancel: null,
      rejectReason: null,
      exchangeOrderId: hash,
      salt: numberOf(body.order?.salt),
      signedTs: e.signedTs,
      filled: 0n,
      filledAmount: 0n,
      filledFees: 0n,
      venueMatched: 0n,
      delayed: false,
      cancelQueued: false,
      reservedCash: 0n,
      reservedShares: 0n,
      createdAt: e.intentTs,
      submittedAt: e.signedTs,
      ackedAt: null,
      closedAt: null,
      tDecisionNs: 0n,
      tSentNs: null,
      tAckNs: null,
    };
    d.core.router.restoreOrder(rt, o, v);
    d.log.warn({ botId: e.botId, clientOrderId: o.id, orderHash: hash, status: o.status }, "journal orphan restored");
    return true;
  }

  /**
   * An open venue order of our API key without attribution: ERROR, notification, never cancelled. `true` the
   * first time the order is seen.
   */
  private unattributed(accountId: string, v: VenueOrder): boolean {
    const hash = v.id.toLowerCase();
    if (this.reported.has(hash)) return false;
    this.reported.add(hash);
    this.d.log.error(
      { accountId, orderHash: hash, assetId: v.assetId, side: v.side },
      "open Astra order without attribution",
    );
    this.d.core.notify({
      severity: "error",
      title: "Unattributed Astra order",
      message: `Order ${shortHash(hash)} (${v.side} ${fmtShares(v.originalSize - v.sizeMatched)} shares${
        v.outcome ? ` ${v.outcome}` : ""
      }) was placed with this platform's API key but belongs to no bot. It was not cancelled — review it on Polymarket.`,
      link: `/accounts/${accountId}`,
      dedupeKey: `reconcile-order:${hash}`,
    });
    return true;
  }

  /**
   * Bots holding more shares than the account (two consecutive runs). Logged to the bots and notified once per episode;
   * returns the number of newly reported tokens.
   */
  private positions(accountId: string, venue: readonly VenuePosition[], sum: ReconcileSummary): number {
    const core = this.d.core;
    const held = new Map<string, bigint>();
    for (const p of venue) held.set(p.assetId, (held.get(p.assetId) ?? 0n) + p.size);
    const bots = new Map<string, { shares: bigint; rts: BotRuntime[]; outcome: string; marketId: string }>();
    for (const rt of this.botsOf(accountId)) {
      for (const p of rt.state.positions.values()) {
        if (p.status !== "open" || p.shares <= 0n) continue;
        let b = bots.get(p.tokenId);
        if (!b) bots.set(p.tokenId, (b = { shares: 0n, rts: [], outcome: p.outcome, marketId: p.marketId }));
        b.shares += p.shares;
        b.rts.push(rt);
      }
    }
    const prev = this.mismatched.get(accountId) ?? new Set<string>();
    const reported = this.mismatchReported.get(accountId) ?? new Set<string>();
    const now = new Set<string>();
    let fresh = 0;
    for (const [tokenId, b] of bots) {
      const acct = held.get(tokenId) ?? 0n;
      if (b.shares - acct < POSITION_TOLERANCE) continue;
      now.add(tokenId);
      if (!prev.has(tokenId)) {
        sum.positionsUnconfirmed++;
        continue;
      }
      sum.positionMismatches.push({ tokenId, bots: b.shares.toString(), account: acct.toString() });
      if (reported.has(tokenId)) continue;
      reported.add(tokenId);
      fresh++;
      const title = this.d.catalog.get(b.marketId)?.title ?? b.marketId;
      const msg = `Position mismatch: bots hold ${fmtShares(b.shares)} shares ${b.outcome}, the account ${fmtShares(acct)} (${title}). Not corrected automatically.`;
      for (const rt of b.rts)
        core.log(rt.id, "WARN", "SYSTEM", msg, { tokenId, bots: b.shares.toString(), account: acct.toString() });
      core.notify({
        severity: "warning",
        title: "Position mismatch",
        message: `Bots hold more ${b.outcome} shares of ${title} than the account (${fmtShares(b.shares)} vs ${fmtShares(acct)}). Not corrected automatically.`,
        link: `/accounts/${accountId}`,
        dedupeKey: `reconcile-position:${accountId}:${tokenId}`,
      });
    }
    this.mismatched.set(accountId, now);
    for (const t of reported) if (!now.has(t)) reported.delete(t);
    this.mismatchReported.set(accountId, reported);
    return fresh;
  }

  private botsOf(accountId: string): BotRuntime[] {
    return [...this.d.core.bots.values()].filter((rt) => rt.state.accountId === accountId && !rt.state.archived);
  }
}

/** The (tradeId, order hash) keys of a venue trade that belong to tracked orders. */
function ourKeys(tr: VenueTrade, tracked: (hash: string) => boolean): { tradeId: string; orderId: string }[] {
  const tradeId = tr.bucketIndex !== null && tr.bucketIndex > 0 ? `${tr.id}#${tr.bucketIndex}` : tr.id;
  const out: { tradeId: string; orderId: string }[] = [];
  const taker = tr.takerOrderId?.toLowerCase();
  if (taker && tracked(taker)) out.push({ tradeId, orderId: taker });
  for (const m of tr.makerOrders) {
    const id = m.orderId?.toLowerCase();
    if (id && tracked(id)) out.push({ tradeId, orderId: id });
  }
  return out;
}

/** Whether the venue's record can be this order. A market BUY is sized in USD, which the record does not show. */
function fits(o: EngineOrder, v: VenueOrder): boolean {
  return (
    v.assetId === o.tokenId &&
    v.side === o.side &&
    (v.orderType === null || v.orderType === o.tif) &&
    v.createdAt >= o.createdAt - LOST_CLOCK_SKEW_MS &&
    (o.type === "MARKET" || v.price === o.price) &&
    ((o.type === "MARKET" && o.side === "BUY") || v.originalSize === o.size)
  );
}

function isFinal(o: EngineOrder): boolean {
  return o.status === "filled" || o.status === "cancelled" || o.status === "rejected";
}

interface BotChanges {
  fillsBooked: number;
  finalized: number;
  restored: number;
}

function describeOwn(c: BotChanges | undefined): string[] {
  const parts: string[] = [];
  if (!c) return parts;
  if (c.fillsBooked) parts.push(`${c.fillsBooked} missed fill${c.fillsBooked === 1 ? "" : "s"} booked`);
  if (c.finalized) parts.push(`${c.finalized} order${c.finalized === 1 ? "" : "s"} closed`);
  if (c.restored) parts.push(`${c.restored} order${c.restored === 1 ? "" : "s"} restored`);
  return parts;
}

function describeAccount(s: ReconcileSummary): string[] {
  const parts: string[] = [];
  if (s.unattributedOrders.length) parts.push(`${s.unattributedOrders.length} unattributed order(s)`);
  if (s.positionMismatches.length) parts.push(`${s.positionMismatches.length} position mismatch(es)`);
  return parts;
}

function jsonSummary(s: ReconcileSummary): Record<string, unknown> {
  return { ...s };
}

function bigintOf(v: unknown): bigint | null {
  if (typeof v === "bigint") return v;
  if ((typeof v === "string" && /^\d+$/.test(v)) || (typeof v === "number" && Number.isSafeInteger(v)))
    return BigInt(v);
  return null;
}

function numberOf(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isSafeInteger(n) ? n : null;
}
