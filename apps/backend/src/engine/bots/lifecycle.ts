/**
 * Market lifecycle of the bots: market close, series rollover, resolution accounting and redemption (DEC-034).
 *
 * - Close: the catalog's status listener (the `endDate` check runs every second here, Gamma / Data API / the market
 *   WS in the catalog) → the bots of the market get `onMarketClosed`, their orders in it are cancelled by id, holders
 *   log "awaiting resolution"; series bots roll over to the next window at once (it was fetched and its books
 *   warmed `ROLLOVER_PREFETCH_SEC` before the end). A missing next window is retried every `ROLLOVER_RETRY_MS`.
 * - Resolution (`resolved` / `canceled`): orders in the market cancelled, every open position resolved
 *   (`resolvePosition`: payout = shares × 1 / 0 / 0.50, floor) with a `resolution` trade. A losing position is
 *   final at once (nothing to redeem); a winning one waits in `core.resolved` for the redeemer. A bot with
 *   live orders in the market waits for them (≤ `SETTLE_ORDERS_WAIT_MS`) so a late fill cannot land on a resolved
 *   position. Closed markets with positions are polled on the Data API every `RESOLUTION_POLL_MS`.
 * - Redeem, per account and one batch at a time: the markets final on chain (`redeemable`) → a `redemptions` row
 *   and the positions `submitted` (committed before the transaction) → the venue's Relayer batch → confirmed:
 *   `redeemPosition` (cash += payout), a `redeem` trade per position, a BALANCE log, the venue cash
 *   re-read. A failed attempt is retried with a growing backoff (60 s × attempt); before a retry the winning tokens'
 *   balances are read: all zero = the earlier transaction went through. After `REDEEM_MAX_ATTEMPTS` the positions
 *   are `failed` (error notification) and retried every `REDEEM_FAILED_RETRY_MS`.
 * - Restart: `recover` gets the resolved positions not yet redeemed and the `submitted` batches; a batch with a
 *   Relayer transaction id waits for that transaction, one without checks the balances first.
 */
import { ONE, divRound, toDec } from "@astra/shared";
import type { Logger } from "pino";
import { shortErrorText } from "../../common/errors.js";
import type { RedeemMarket, RedeemOutcome } from "../../venues/types.js";
import { redeemPosition, resolvePosition } from "../accounting/book.js";
import type { Scheduler, TimerHandle } from "../core/clock.js";
import type { MarketRuntime, MarketStatus, PositionState } from "../model.js";
import type { MarketDataHub } from "../ports.js";
import type { TradingCore } from "./core.js";
import { positionRow, tradeDto, tradeRow, type TradeRecord } from "./dto.js";
import { fmtShares, fmtSignedUsd, fmtUsd, shortHash } from "./format.js";
import { RETAIN_FINAL_MS } from "./trades.js";
import { marketInfoOf, type BotRuntime } from "./runtime.js";

export const LIFECYCLE_TICK_MS = 1_000;
/** The next window of a series is loaded and its books subscribed this long before the current one ends. */
export const ROLLOVER_PREFETCH_SEC = 120;
/** Prefetch retry while the next window is not listed yet. */
export const PREFETCH_RETRY_MS = 10_000;
/** A prefetched market stays retained this long after its window started (the bots retain it by then). */
export const PREFETCH_HOLD_MS = 60_000;
/** A series bot without an open market of its series looks for one this often. */
export const ROLLOVER_RETRY_MS = 2_000;
export const RESOLUTION_POLL_MS = 60_000;
/** A resolution waits at most this long for the bot's orders in the market to reach a final status. */
export const SETTLE_ORDERS_WAIT_MS = 30_000;
/** Pending redemptions are checked for on-chain readiness this often. */
export const REDEEM_POLL_MS = 30_000;
/** At most one Relayer redeem transaction a minute per account. */
export const REDEEM_MIN_INTERVAL_MS = 60_000;
export const REDEEM_MAX_ATTEMPTS = 5;
/** Backoff of attempt n: `REDEEM_BACKOFF_MS × n`. */
export const REDEEM_BACKOFF_MS = 60_000;
export const REDEEM_FAILED_RETRY_MS = 600_000;
/** The `redemptions` row and the `submitted` positions are committed before the transaction (≤ this long). */
export const REDEEM_WRITE_WAIT_MS = 5_000;

export interface LifecycleCatalog {
  get(marketId: string): MarketRuntime | undefined;
  ensure(marketId: string): Promise<MarketRuntime>;
  currentOfSeries(seriesId: string): Promise<MarketRuntime | null>;
  nextOfSeries(seriesId: string): Promise<MarketRuntime | null>;
  closeExpired(now?: number): void;
  checkResolutions(ids: readonly string[]): Promise<void>;
  seriesLabel(seriesId: string): string | null;
  setStatusListener(fn: (m: MarketRuntime, prev: MarketStatus) => void): void;
}

/** The account service's redeem side (set once the service exists, `TradingStack.setAccounts`). */
export interface LifecycleAccounts {
  isOpen(accountId: string): boolean;
  redeemable(accountId: string, conditionIds: readonly string[]): Promise<Set<string>>;
  redeem(
    accountId: string,
    markets: readonly RedeemMarket[],
    onSubmitted: (txId: string) => void,
  ): Promise<RedeemOutcome>;
  redeemWait(accountId: string, txId: string): Promise<RedeemOutcome>;
  tokenBalances(accountId: string, tokenIds: readonly string[]): Promise<Map<string, bigint>>;
  cash(accountId: string): Promise<bigint>;
}

export interface LifecycleDeps {
  core: TradingCore;
  catalog: LifecycleCatalog;
  hub: Pick<MarketDataHub, "retain" | "release">;
  scheduler: Scheduler;
  log: Pick<Logger, "info" | "warn" | "error">;
}

/** A `redemptions` row still `submitted` at start-up. */
export interface SubmittedRedemption {
  id: string;
  accountId: string;
  relayerTxId: string | null;
  attempts: number;
  createdAt: number;
}

interface RedeemBatch {
  id: string;
  accountId: string;
  positions: PositionState[];
  conditionIds: string[];
  attempts: number;
  txId: string | null;
  /** Earliest time of the next attempt. */
  nextAt: number;
  /** Loaded at start-up with a Relayer transaction id: wait for it before anything else. */
  resumeTx: boolean;
  /** The `redemptions` row is committed: no Relayer transaction is sent before it is. */
  saved: boolean;
}

interface Settling {
  since: number;
  holders: Map<string, { name: string; amount: bigint; pnl: bigint }>;
}

const hhmm = (ms: number): string => new Date(ms).toISOString().slice(11, 16);
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class MarketLifecycle {
  private accounts: LifecycleAccounts | null = null;
  private timer: TimerHandle | undefined;
  private started = false;
  private lastSeriesScan = 0;
  private lastResolutionPoll = 0;
  private lastRedeemPoll = 0;
  /** Next-window markets retained ahead of the rollover: market id → tokens. */
  private readonly prefetched = new Map<string, string[]>();
  /** Current market id → last prefetch try (`Infinity` once found). */
  private readonly prefetchAt = new Map<string, number>();
  private readonly seriesLoads = new Map<string, Promise<MarketRuntime | null>>();
  private readonly rolloverWarned = new Set<string>();
  private readonly settling = new Map<string, Settling>();
  private readonly unresolvable = new Set<string>();
  private readonly batches = new Map<string, RedeemBatch>();
  private readonly busy = new Set<string>();
  private readonly failedAt = new Map<string, number>();
  /** Last Relayer submission per account (see `REDEEM_MIN_INTERVAL_MS`). */
  private readonly lastSubmit = new Map<string, number>();
  /** Failed positions already logged and notified (a failure repeats every 10 minutes until it goes through). */
  private readonly failReported = new Set<string>();

  constructor(private readonly d: LifecycleDeps) {}

  setAccounts(accounts: LifecycleAccounts): void {
    this.accounts = accounts;
  }

  /**
   * Start-up: the resolved positions not yet redeemed and the `submitted` batches. Positions `submitted`
   * without a batch go back to `pending`.
   */
  recover(positions: readonly PositionState[], redemptions: readonly SubmittedRedemption[]): void {
    const core = this.d.core;
    const now = core.clock();
    for (const p of positions) {
      if (!core.bots.has(p.botId)) continue;
      core.resolved.set(p.id, p);
      if (p.redeemStatus === "failed") this.failedAt.set(p.id, now);
    }
    for (const r of redemptions) {
      const ps = positions.filter(
        (p) => p.redemptionId === r.id && p.redeemStatus === "submitted" && core.bots.has(p.botId),
      );
      if (ps.length === 0) {
        core.enqueue({
          kind: "redemption",
          row: { id: r.id, state: "failed", error: "No submitted positions at restart", updatedAt: now },
        });
        continue;
      }
      this.batches.set(r.id, {
        id: r.id,
        accountId: r.accountId,
        positions: ps,
        conditionIds: [...new Set(ps.map((p) => p.marketId))],
        attempts: r.attempts,
        txId: r.relayerTxId,
        nextAt: 0,
        resumeTx: r.relayerTxId !== null,
        saved: true,
      });
    }
    for (const p of core.resolved.values()) {
      if (p.redeemStatus !== "submitted" || (p.redemptionId && this.batches.has(p.redemptionId))) continue;
      p.redeemStatus = "pending";
      core.enqueue({ kind: "position", row: positionRow(p, now) });
    }
  }

  /** After the bots resumed: the status listener, positions of markets already resolved, the tick. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.d.catalog.setStatusListener((m, prev) => this.onStatus(m, prev));
    this.scanResolved();
    this.timer = this.d.scheduler.after(LIFECYCLE_TICK_MS, () => this.tick());
  }

  stop(): void {
    this.started = false;
    this.d.scheduler.cancel(this.timer);
    this.timer = undefined;
    for (const tokens of this.prefetched.values()) this.d.hub.release(tokens);
    this.prefetched.clear();
  }

  private tick(): void {
    if (!this.started) return;
    const now = this.d.core.clock();
    try {
      this.d.catalog.closeExpired(now);
      this.prefetch(now);
      if (now - this.lastSeriesScan >= ROLLOVER_RETRY_MS) {
        this.lastSeriesScan = now;
        this.scanSeries(now);
      }
      for (const [id, s] of [...this.settling]) {
        const m = this.d.catalog.get(id);
        if (m) this.settle(m, s, now - s.since >= SETTLE_ORDERS_WAIT_MS);
        else this.settling.delete(id);
      }
      if (now - this.lastResolutionPoll >= RESOLUTION_POLL_MS) {
        this.lastResolutionPoll = now;
        this.pollResolutions();
      }
      if (now - this.lastRedeemPoll >= REDEEM_POLL_MS) {
        this.lastRedeemPoll = now;
        this.redeemAll(now);
      }
      this.retryBatches(now);
    } catch (err) {
      this.d.log.error({ err: err instanceof Error ? err.stack : String(err) }, "market lifecycle tick failed");
    }
    this.timer = this.d.scheduler.after(LIFECYCLE_TICK_MS, () => this.tick());
  }

  /* ================================================================ status changes */

  private onStatus(m: MarketRuntime, prev: MarketStatus): void {
    if (!this.started) return;
    if (prev === "open" && m.status !== "open") this.onClosed(m);
    if ((m.status === "resolved" || m.status === "canceled") && prev !== m.status) this.onResolved(m);
  }

  private onClosed(m: MarketRuntime): void {
    const core = this.d.core;
    const info = marketInfoOf(m);
    for (const rt of core.bots.values()) {
      if (rt.marketIds.has(m.id)) {
        rt.updateMarket(m);
        if (rt.active) rt.deliver("onMarketClosed", (i) => i.onMarketClosed?.(info));
      }
      core.cancelMarketOrders(rt, m, "market closed");
      if (rt.marketIds.has(m.id)) core.syncTokens(rt);
      if (holds(rt, m.id)) {
        core.log(rt.id, "INFO", "MARKET", `Market closed — awaiting resolution: ${m.title}`, { marketId: m.id });
        core.ui.metrics(rt.id);
      }
    }
    const seriesId = m.seriesId;
    if (seriesId)
      for (const rt of core.bots.values()) if (this.seriesOf(rt).includes(seriesId)) void this.rollover(rt, seriesId);
  }

  private onResolved(m: MarketRuntime): void {
    const core = this.d.core;
    const info = marketInfoOf(m);
    for (const rt of core.bots.values()) {
      const bound = rt.marketIds.has(m.id);
      if (bound) rt.updateMarket(m);
      if ((bound || holds(rt, m.id)) && rt.active) rt.deliver("onMarketResolved", (i) => i.onMarketResolved?.(info));
      core.cancelMarketOrders(rt, m, "market resolved");
    }
    let s = this.settling.get(m.id);
    if (!s) this.settling.set(m.id, (s = { since: core.clock(), holders: new Map() }));
    this.settle(m, s, false);
  }

  /** Positions of markets the catalog already knows as resolved (start-up, missed listener calls). */
  private scanResolved(): void {
    const seen = new Set<string>();
    for (const rt of this.d.core.bots.values()) {
      for (const p of rt.state.positions.values()) {
        if (p.status !== "open" || seen.has(p.marketId)) continue;
        seen.add(p.marketId);
        const m = this.d.catalog.get(p.marketId);
        if (m && (m.status === "resolved" || m.status === "canceled") && !this.settling.has(m.id)) this.onResolved(m);
      }
    }
  }

  /** Data API check of closed markets with open positions (the market WS may have missed the resolution). */
  private pollResolutions(): void {
    this.scanResolved();
    const ids = new Set<string>();
    for (const rt of this.d.core.bots.values()) {
      for (const p of rt.state.positions.values()) {
        if (p.status === "open" && this.d.catalog.get(p.marketId)?.status === "closed") ids.add(p.marketId);
      }
    }
    if (ids.size > 0) void this.d.catalog.checkResolutions([...ids]);
  }

  /* ================================================================ series rollover */

  /** Series ids in the bot's selection. */
  private seriesOf(rt: BotRuntime): string[] {
    const s = rt.state;
    if (!rt.active || s.status !== "running") return [];
    const manifest = this.d.core.manifest(s.strategyId);
    if (!manifest) return [];
    return s.marketSelection.filter((id) => manifest.markets.some((e) => e.id === id && e.kind === "series"));
  }

  private boundOpen(rt: BotRuntime, seriesId: string, now: number): boolean {
    for (const i of rt.markets) {
      if (i.seriesId !== seriesId) continue;
      const m = this.d.catalog.get(i.marketId);
      if (m && m.status === "open" && m.endDate > now) return true;
    }
    return false;
  }

  private scanSeries(now: number): void {
    for (const rt of this.d.core.bots.values()) {
      for (const seriesId of this.seriesOf(rt))
        if (!this.boundOpen(rt, seriesId, now)) void this.rollover(rt, seriesId);
    }
  }

  private currentOf(seriesId: string): Promise<MarketRuntime | null> {
    let p = this.seriesLoads.get(seriesId);
    if (!p) {
      p = this.d.catalog
        .currentOfSeries(seriesId)
        .catch((err: unknown) => {
          this.d.log.warn({ seriesId, err: errText(err) }, "series market lookup failed");
          return null;
        })
        .finally(() => this.seriesLoads.delete(seriesId));
      this.seriesLoads.set(seriesId, p);
    }
    return p;
  }

  /** Moves a running series bot to the series' current window. */
  private async rollover(rt: BotRuntime, seriesId: string): Promise<void> {
    const core = this.d.core;
    const next = await this.currentOf(seriesId);
    const now = core.clock();
    if (!this.started || !this.seriesOf(rt).includes(seriesId) || this.boundOpen(rt, seriesId, now)) return;
    const label = this.d.catalog.seriesLabel(seriesId) ?? `Series ${seriesId}`;
    const key = `${rt.id}|${seriesId}`;
    if (!next || next.status !== "open" || next.endDate <= now) {
      if (!this.rolloverWarned.has(key)) {
        this.rolloverWarned.add(key);
        core.log(rt.id, "WARN", "MARKET", `${label}: no open market for the current window yet — retrying`, {
          seriesId,
        });
      }
      return;
    }
    this.rolloverWarned.delete(key);
    const markets: MarketRuntime[] = [];
    for (const i of rt.markets) {
      const m = this.d.catalog.get(i.marketId);
      if (m && !(m.seriesId === seriesId && m.id !== next.id)) markets.push(m);
    }
    if (!markets.includes(next)) markets.push(next);
    core.rebindMarkets(rt, markets);
    const info = marketInfoOf(next);
    rt.deliver("onMarketOpen", (i) => i.onMarketOpen?.(info));
    core.log(rt.id, "DEBUG", "MARKET", `${label} rolled over to market ending ${hhmm(next.endDate)} UTC`, {
      seriesId,
      marketId: next.id,
    });
  }

  /** Loads the next window of every running series market ending soon and warms its books. */
  private prefetch(now: number): void {
    const seen = new Set<string>();
    for (const rt of this.d.core.bots.values()) {
      if (!rt.active) continue;
      for (const i of rt.markets) {
        const seriesId = i.seriesId;
        if (!seriesId || seen.has(i.marketId)) continue;
        seen.add(i.marketId);
        const m = this.d.catalog.get(i.marketId);
        if (!m || m.status !== "open" || m.endDate - now > ROLLOVER_PREFETCH_SEC * 1000) continue;
        const last = this.prefetchAt.get(m.id);
        if (last !== undefined && now - last < PREFETCH_RETRY_MS) continue;
        this.prefetchAt.set(m.id, now);
        this.d.catalog
          .nextOfSeries(seriesId)
          .then((next) => {
            if (!next || next.id === m.id) return;
            this.prefetchAt.set(m.id, Infinity);
            if (!this.started || this.prefetched.has(next.id)) return;
            const tokens = next.tokens.map((t) => t.tokenId);
            this.d.hub.retain(tokens);
            this.prefetched.set(next.id, tokens);
          })
          .catch((err: unknown) => this.d.log.warn({ seriesId, err: errText(err) }, "series prefetch failed"));
      }
    }
    for (const [id, tokens] of this.prefetched) {
      const m = this.d.catalog.get(id);
      if (m && m.status === "open" && (m.startDate ?? 0) + PREFETCH_HOLD_MS > now) continue;
      this.d.hub.release(tokens);
      this.prefetched.delete(id);
    }
    for (const id of this.prefetchAt.keys()) if (this.d.catalog.get(id)?.status !== "open") this.prefetchAt.delete(id);
  }

  /* ================================================================ resolution accounting */

  /**
   * Resolves the open positions of a resolved / canceled market, bot by bot; a bot with live orders in the market
   * waits for them unless `force`. The notification goes out when every bot is done.
   */
  private settle(m: MarketRuntime, s: Settling, force: boolean): void {
    if (m.status !== "resolved" && m.status !== "canceled") {
      this.settling.delete(m.id);
      return;
    }
    const canceled = m.status === "canceled";
    const winner = canceled ? null : m.winningOutcome;
    if (!canceled && winner === null) {
      this.settling.delete(m.id);
      if (!this.unresolvable.has(m.id)) {
        this.unresolvable.add(m.id);
        this.d.log.warn({ marketId: m.id }, "market resolved without a known winning outcome: positions stay open");
      }
      return;
    }
    const core = this.d.core;
    let waiting = false;
    for (const rt of core.bots.values()) {
      const ps = [...rt.state.positions.values()].filter(
        (p) => p.marketId === m.id && p.status === "open" && p.shares > 0n,
      );
      if (ps.length === 0) continue;
      if (!force && core.marketOrders(rt, m.id) > 0) {
        waiting = true;
        continue;
      }
      this.resolveBot(rt, m, ps, winner, s);
    }
    if (waiting) return;
    this.settling.delete(m.id);
    this.notifyResolved(m, winner, s);
    this.lastRedeemPoll = 0;
  }

  private resolveBot(
    rt: BotRuntime,
    m: MarketRuntime,
    ps: readonly PositionState[],
    winner: string | null,
    s: Settling,
  ): void {
    const core = this.d.core;
    const st = rt.state;
    const now = core.clock();
    let amount = 0n;
    let pnl = 0n;
    for (const p of ps) {
      const pps = winner === null ? ONE / 2n : p.outcome === winner ? ONE : 0n;
      let eff: ReturnType<typeof resolvePosition>;
      try {
        eff = resolvePosition(st.acct, p, pps, now);
      } catch (err) {
        core.errorBot(rt, `Resolution accounting failed: ${shortErrorText(err)}`, "SYSTEM");
        continue;
      }
      st.positions.delete(p.tokenId);
      const trade = this.trade(p, "resolution", pps, eff.payout, eff.realizedDelta, null, null, now);
      core.enqueue({ kind: "trade", row: tradeRow(trade) });
      core.ui.trade(st.id, tradeDto(trade));
      const ctx = {
        marketId: m.id,
        winner,
        shares: toDec(p.shares),
        amount: toDec(eff.payout),
        realizedPnl: toDec(eff.realizedDelta),
      };
      const sh = fmtShares(p.shares);
      if (eff.payout === 0n) {
        // Nothing to redeem: final now (a losing position is never redeemed on chain).
        redeemPosition(st.acct, p);
        p.redeemedAt = now;
        core.log(
          st.id,
          "INFO",
          "BALANCE",
          `Market resolved: ${winner} won. ${sh} shares ${p.outcome} expired worthless (${fmtSignedUsd(eff.realizedDelta)})`,
          ctx,
        );
        this.retainFinal(p);
      } else {
        core.resolved.set(p.id, p);
        core.log(
          st.id,
          "INFO",
          "MARKET",
          winner === null
            ? `Market canceled: ${m.title} — redeeming ${sh} shares ${p.outcome} @ 50¢`
            : `Market resolved: ${winner} won — redeeming ${sh} shares ${p.outcome}`,
          ctx,
        );
      }
      core.enqueue({ kind: "position", row: positionRow(p, now) });
      core.ui.position(st.id, p.id);
      amount += eff.payout;
      pnl += eff.realizedDelta;
    }
    const prev = s.holders.get(st.id);
    s.holders.set(st.id, { name: st.name, amount: (prev?.amount ?? 0n) + amount, pnl: (prev?.pnl ?? 0n) + pnl });
    this.botChanged(rt);
  }

  /** Only stand-alone markets with holders are announced: the windows of a series resolve every few minutes. */
  private notifyResolved(m: MarketRuntime, winner: string | null, s: Settling): void {
    if (m.seriesId || s.holders.size === 0) return;
    const holders = [...s.holders.entries()];
    const who = holders
      .map(
        ([, h]) =>
          `${h.name} ${h.pnl >= 0n ? "redeemed" : "lost"} ${h.pnl >= 0n ? `+${fmtUsd(h.amount)}` : fmtUsd(-h.pnl)}`,
      )
      .join(", ");
    this.d.core.notify({
      severity: holders.some(([, h]) => h.pnl < 0n) ? "warning" : "info",
      title: winner !== null ? "Market resolved" : "Market canceled",
      message: `${m.title}: ${winner !== null ? `${winner} won` : "market canceled, 50¢ per share refunded"}. ${who}.`,
      link: `/bots/${holders[0]![0]}`,
      dedupeKey: `market-resolved:${m.id}`,
    });
  }

  /* ================================================================ redeem */

  private eligible(p: PositionState, now: number): boolean {
    if (p.payout === null || p.payout <= 0n) return false;
    if (p.redeemStatus === "pending") return true;
    return p.redeemStatus === "failed" && now - (this.failedAt.get(p.id) ?? 0) >= REDEEM_FAILED_RETRY_MS;
  }

  private redeemAll(now: number): void {
    if (!this.accounts) return;
    const ids = new Set<string>();
    for (const p of this.d.core.resolved.values()) if (this.eligible(p, now)) ids.add(p.accountId);
    for (const id of ids)
      if (!this.busy.has(id) && this.accounts.isOpen(id) && this.mayRedeem(id, now)) void this.redeemAccount(id);
  }

  private mayRedeem(accountId: string, now: number): boolean {
    return now - (this.lastSubmit.get(accountId) ?? Number.NEGATIVE_INFINITY) >= REDEEM_MIN_INTERVAL_MS;
  }

  /** One batch of the account's redeemable positions (the account's markets final on chain). */
  private async redeemAccount(accountId: string): Promise<void> {
    const acc = this.accounts;
    if (!acc || this.busy.has(accountId)) return;
    this.busy.add(accountId);
    const core = this.d.core;
    try {
      const cands = [...core.resolved.values()].filter(
        (p) => p.accountId === accountId && this.eligible(p, core.clock()),
      );
      if (cands.length === 0) return;
      const ready = await acc.redeemable(accountId, [...new Set(cands.map((p) => p.marketId))]);
      const now = core.clock();
      const ps = cands.filter((p) => ready.has(p.marketId) && this.eligible(p, now));
      if (ps.length === 0 || !this.started) return;
      const batch: RedeemBatch = {
        id: core.id(),
        accountId,
        positions: ps,
        conditionIds: [...new Set(ps.map((p) => p.marketId))],
        attempts: 0,
        txId: null,
        nextAt: 0,
        resumeTx: false,
        saved: false,
      };
      core.enqueue(
        {
          kind: "redemption",
          row: {
            id: batch.id,
            accountId,
            conditionIds: batch.conditionIds,
            relayerTxId: null,
            state: "submitted",
            attempts: 0,
            payoutTotalMicros: null,
            error: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        batch.id,
      );
      for (const p of ps) {
        p.redeemStatus = "submitted";
        p.redemptionId = batch.id;
        this.failedAt.delete(p.id);
        core.enqueue({ kind: "position", row: positionRow(p, now) }, batch.id);
        core.ui.position(p.botId, p.id);
      }
      this.batches.set(batch.id, batch);
      if (await this.awaitSaved(batch)) await this.submit(batch);
    } catch (err) {
      this.d.log.warn({ accountId, err: errText(err) }, "redeem check failed");
    } finally {
      this.busy.delete(accountId);
    }
  }

  /**
   * Waits for the batch's `redemptions` row. Dead-lettered: the batch is dropped and its positions go back to
   * `pending`. Not saved yet: the batch is retried later (the retry waits again, then checks the balances).
   */
  private async awaitSaved(batch: RedeemBatch): Promise<boolean> {
    if (batch.saved) return true;
    const core = this.d.core;
    const outcome = await core.wait(batch.id, REDEEM_WRITE_WAIT_MS);
    if (outcome === "committed") {
      batch.saved = true;
      return true;
    }
    if (outcome === "deadletter") {
      this.batches.delete(batch.id);
      for (const p of batch.positions) {
        p.redeemStatus = "pending";
        p.redemptionId = null;
      }
      this.d.log.error(
        { accountId: batch.accountId, redemptionId: batch.id },
        "redemption row could not be saved; retrying later",
      );
      return false;
    }
    batch.nextAt = core.clock() + REDEEM_BACKOFF_MS;
    this.d.log.warn(
      { accountId: batch.accountId, redemptionId: batch.id },
      "redemption row not saved yet; submitting later",
    );
    return false;
  }

  /** One Relayer attempt of a batch (the caller holds the account's `busy`). */
  private async submit(batch: RedeemBatch): Promise<void> {
    const acc = this.accounts!;
    const core = this.d.core;
    batch.attempts++;
    core.enqueue({ kind: "redemption", row: { id: batch.id, attempts: batch.attempts, updatedAt: core.clock() } });
    try {
      const markets: RedeemMarket[] = [];
      for (const c of batch.conditionIds) {
        const m = this.d.catalog.get(c) ?? (await this.d.catalog.ensure(c));
        markets.push({ conditionId: c, negRisk: m.negRisk });
      }
      this.lastSubmit.set(batch.accountId, core.clock());
      const out = await acc.redeem(batch.accountId, markets, (txId) => {
        batch.txId = txId;
        core.enqueue({ kind: "redemption", row: { id: batch.id, relayerTxId: txId, updatedAt: core.clock() } });
      });
      await this.confirm(batch, out);
    } catch (err) {
      this.attemptFailed(batch, err);
    }
  }

  private retryBatches(now: number): void {
    const acc = this.accounts;
    if (!acc) return;
    for (const b of this.batches.values()) {
      if (b.nextAt > now || this.busy.has(b.accountId) || !acc.isOpen(b.accountId) || !this.mayRedeem(b.accountId, now))
        continue;
      void this.retry(b);
    }
  }

  /**
   * A batch after a failed attempt or a restart: the pending Relayer transaction of a restart first; otherwise the
   * winning tokens' balances — all zero means an earlier transaction redeemed them — then a new attempt.
   */
  private async retry(batch: RedeemBatch): Promise<void> {
    const acc = this.accounts!;
    this.busy.add(batch.accountId);
    try {
      if (batch.resumeTx && batch.txId) {
        batch.resumeTx = false;
        try {
          await this.confirm(batch, await acc.redeemWait(batch.accountId, batch.txId));
        } catch (err) {
          this.attemptFailed(batch, err);
        }
        return;
      }
      if (!(await this.awaitSaved(batch))) return;
      let balances: Map<string, bigint>;
      try {
        balances = await acc.tokenBalances(batch.accountId, [...new Set(batch.positions.map((p) => p.tokenId))]);
      } catch (err) {
        this.attemptFailed(batch, err);
        return;
      }
      if ([...balances.values()].every((b) => b === 0n)) await this.confirm(batch, { txHash: null, payout: null });
      else await this.submit(batch);
    } finally {
      this.busy.delete(batch.accountId);
    }
  }

  private attemptFailed(batch: RedeemBatch, err: unknown): void {
    const core = this.d.core;
    const now = core.clock();
    const msg = shortErrorText(err);
    if (batch.attempts < REDEEM_MAX_ATTEMPTS) {
      batch.nextAt = now + REDEEM_BACKOFF_MS * Math.max(1, batch.attempts);
      core.enqueue({ kind: "redemption", row: { id: batch.id, error: msg, updatedAt: now } });
      this.d.log.warn(
        { accountId: batch.accountId, redemptionId: batch.id, attempt: batch.attempts, err: errText(err) },
        "redeem attempt failed",
      );
      return;
    }
    this.d.log.error(
      { accountId: batch.accountId, redemptionId: batch.id, attempts: batch.attempts, err: errText(err) },
      "redemption failed",
    );
    this.batches.delete(batch.id);
    let total = 0n;
    const bots = new Set<string>();
    let fresh = false;
    for (const p of batch.positions) {
      if (p.redeemStatus !== "submitted") continue;
      p.redeemStatus = "failed";
      this.failedAt.set(p.id, now);
      total += p.payout ?? 0n;
      bots.add(p.botId);
      if (!this.failReported.has(p.id)) fresh = true;
      this.failReported.add(p.id);
      core.enqueue({ kind: "position", row: positionRow(p, now) });
      core.ui.position(p.botId, p.id);
    }
    core.enqueue({ kind: "redemption", row: { id: batch.id, state: "failed", error: msg, updatedAt: now } });
    // Once per failed position: the 10-minute retries of the same positions stay in pino and `redemptions`.
    if (!fresh) return;
    const text = `Redemption of ${fmtUsd(total)} failed after ${batch.attempts} attempts: ${msg}`;
    for (const botId of bots)
      core.log(botId, "ERROR", "BALANCE", `${text} — retrying in 10 minutes`, { redemptionId: batch.id });
    const first = [...bots][0];
    core.notify({
      severity: "error",
      title: "Redemption failed",
      message: `${text}. It is retried every 10 minutes.`,
      ...(first ? { link: `/bots/${first}` } : {}),
      dedupeKey: `redeem-failed:${batch.accountId}`,
    });
  }

  /** The batch went through: cash, `redeem` trades, logs, the on-chain payout compared with the booked one. */
  private async confirm(batch: RedeemBatch, out: RedeemOutcome): Promise<void> {
    const core = this.d.core;
    this.batches.delete(batch.id);
    const readAt = core.clock();
    const cash = await this.accounts!.cash(batch.accountId).catch((err: unknown) => {
      this.d.log.warn({ accountId: batch.accountId, err: errText(err) }, "cash read after redeem failed");
      return null;
    });
    if (cash !== null) core.setRealCash(batch.accountId, cash, readAt);
    const now = core.clock();
    let total = 0n;
    const bots = new Map<string, BotRuntime>();
    for (const p of batch.positions) {
      if (p.redeemStatus === "redeemed" || p.payout === null) continue;
      const rt = core.bots.get(p.botId);
      if (!rt) continue;
      try {
        redeemPosition(rt.state.acct, p);
      } catch (err) {
        core.errorBot(rt, `Redeem accounting failed: ${shortErrorText(err)}`, "SYSTEM");
        continue;
      }
      this.failReported.delete(p.id);
      p.redeemedAt = now;
      total += p.payout;
      const pps = p.shares > 0n ? divRound(p.payout * ONE, p.shares, "halfEven") : 0n;
      const trade = this.trade(p, "redeem", pps, p.payout, null, out.txHash, batch.id, now);
      core.enqueue({ kind: "trade", row: tradeRow(trade) });
      core.ui.trade(p.botId, tradeDto(trade));
      core.enqueue({ kind: "position", row: positionRow(p, now) });
      core.ui.position(p.botId, p.id);
      const m = this.d.catalog.get(p.marketId);
      const sh = fmtShares(p.shares);
      const ctx = {
        marketId: p.marketId,
        redemptionId: batch.id,
        txHash: out.txHash,
        shares: toDec(p.shares),
        amount: toDec(p.payout),
      };
      core.log(
        p.botId,
        "INFO",
        "BALANCE",
        m?.status === "canceled"
          ? `Market canceled: ${m.title}. Redeemed ${sh} shares ${p.outcome} @ 50¢ → +${fmtUsd(p.payout)}`
          : `Market resolved: ${m?.winningOutcome ?? p.outcome} won. Redeemed ${sh} shares → +${fmtUsd(p.payout)}`,
        ctx,
      );
      this.retainFinal(p);
      bots.set(rt.id, rt);
    }
    core.enqueue({
      kind: "redemption",
      row: {
        id: batch.id,
        state: "confirmed",
        payoutTotalMicros: total,
        relayerTxId: batch.txId,
        error: null,
        updatedAt: now,
      },
    });
    for (const rt of bots.values()) this.botChanged(rt);
    if (out.payout !== null) {
      // The on-chain payout covers the whole wallet balance of the markets (other bots' / unattributed shares too).
      const short = out.payout < total - BigInt(batch.positions.length);
      const tx = out.txHash ? shortHash(out.txHash) : batch.id.slice(0, 8);
      const ctx = { redemptionId: batch.id, txHash: out.txHash, onchain: toDec(out.payout), booked: toDec(total) };
      for (const rt of bots.values()) {
        if (short) {
          core.log(
            rt.id,
            "WARN",
            "SYSTEM",
            `Redeem ${tx}: on-chain payout ${fmtUsd(out.payout)} is below the booked ${fmtUsd(total)}`,
            ctx,
          );
        } else {
          core.log(
            rt.id,
            "DEBUG",
            "SYSTEM",
            `Redeem ${tx} confirmed: on-chain payout ${fmtUsd(out.payout)} (booked ${fmtUsd(total)})`,
            ctx,
          );
        }
      }
    }
    core.requestSync(batch.accountId);
  }

  /* ================================================================ helpers */

  private trade(
    p: PositionState,
    kind: "resolution" | "redeem",
    price: bigint,
    amount: bigint,
    realizedPnl: bigint | null,
    txHash: string | null,
    redemptionId: string | null,
    ts: number,
  ): TradeRecord {
    return {
      id: this.d.core.id(),
      botId: p.botId,
      accountId: p.accountId,
      orderId: null,
      marketId: p.marketId,
      tokenId: p.tokenId,
      outcome: p.outcome,
      exchangeTradeId: null,
      exchangeOrderId: null,
      positionId: p.id,
      kind,
      side: null,
      liquidityRole: null,
      price,
      shares: p.shares,
      amount,
      fee: 0n,
      realizedPnl,
      settlementStatus: null,
      txHash,
      ts,
      redemptionId,
    };
  }

  /** A final (redeemed) position stays visible to the UI events for a while, then leaves `core.resolved`. */
  private retainFinal(p: PositionState): void {
    const core = this.d.core;
    core.resolved.set(p.id, p);
    this.d.scheduler.after(RETAIN_FINAL_MS, () => {
      if (core.resolved.get(p.id) === p && p.redeemStatus === "redeemed") core.resolved.delete(p.id);
    });
  }

  private botChanged(rt: BotRuntime): void {
    const core = this.d.core;
    core.persistBot(rt.state);
    core.equityPoint(rt, false);
    core.syncTokens(rt);
    core.ui.metrics(rt.id);
    core.ui.bot(rt.id);
    core.ui.account(rt.state.accountId);
  }
}

/** The bot holds an open position in the market. */
function holds(rt: BotRuntime, marketId: string): boolean {
  for (const p of rt.state.positions.values())
    if (p.marketId === marketId && p.status === "open" && p.shares > 0n) return true;
  return false;
}
