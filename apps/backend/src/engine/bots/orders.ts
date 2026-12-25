/**
 * OrderRouter: the life of an order on the engine thread, from the strategy's intent to the booked fill.
 *
 * - `place` runs the risk gate synchronously. A reject becomes a `rejected` order row, a `RISK` / WARN log and an
 *   `onOrderUpdate(rejected)` (queued behind the running callback by the runtime). A pass reserves the order's worst
 *   case cost, persists the order `pending_submit` and puts it into the bot's outbox.
 * - `flush` (right after the bot's callback, so orders placed together travel together) sends the outbox through the
 *   account's rate limiter: chunks of ≤ 15 orders, closing SELLs in the priority lane; a request that waits longer
 *   than `ORDER_QUEUE_TIMEOUT_MS` rejects its orders with `rate limited`.
 * - The HTTP answer acks the order (`accepted`, `Placed …` log) and sets its venue status; the user WS channel
 *   (`onOrder`) moves it on; trades (`onTrade`) become fills in the `TradeBook` (`trades.ts`), which reports back what
 *   they mean for the order.
 * - Status only moves forward and is derived from quantities (`venueMatched`); while a cancel is in flight the
 *   status to restore is updated instead. The final `onOrderUpdate` waits until every matched share is booked
 *   (or `FINAL_FALLBACK_MS`), so a strategy never sees `filled` before its `onFill`s.
 * - The answer to a cancel does not say how much had matched before it, and that trade may still be on its way. The
 *   order stays `pending_cancel` with its whole reserve until the user channel or the order's record says so
 *   (`confirmCancel`).
 * - A request whose outcome is unknown (bytes sent, no answer, worker lost) keeps its reserve and goes through the
 *   unknown procedure (DEC-025): one resend within 1 s of the decision, else `GET /data/order` polling for
 *   `UNKNOWN_WINDOW_MS`, then a cancel by id and a last GET; a venue that does not know it → `rejected`
 *   (`network error`). An order whose id was lost with its worker cannot be asked for; it is looked for among the
 *   account's open orders and trades instead (`lookForLost`).
 */
import { max, shares } from "@astra/shared";
import type { TimerHandle } from "../core/clock.js";
import type { PaperLane } from "../core/paper-lane.js";
import type { EngineOrder, EngineOrderStatus } from "../model.js";
import type {
  AccountRateLimiter,
  CancelOutcome,
  ExecTimings,
  ExecutionPool,
  SignedMsg,
  SubmitCallbacks,
  SubmitIntent,
  SubmitOutcome,
} from "../ports.js";
import { checkOrder, type CloseAction, type GateEnv } from "../risk/gate.js";
import { normalizeIntent } from "../risk/normalize.js";
import { R } from "../risk/reasons.js";
import { applyReserve, isFinalStatus } from "../risk/reserves.js";
import type { OrderIntent, OrderUpdateStatus } from "../strategy-sdk/types.js";
import type { RttOp } from "../../venues/paper/types.js";
import type { RateLimitInfo } from "../../venues/transport.js";
import type { SubmitResult, VenueOrder, VenueOrderStatus } from "../../venues/types.js";
import { isVenueError, type VenueError } from "../../venues/errors.js";
import type { UserOrderEvent, UserTradeEvent } from "../../venues/polymarket/user-ws.js";
import { orderRow } from "./dto.js";
import { lcFirst, placedText, shortHash } from "./format.js";
import type { LatencySink } from "../latency.js";
import type { EngineMetrics } from "../metrics.js";
import { NO_FEES, acceptedOrder, quantityStatus, refusedOrder, rttOpOf, submitIntent } from "./order-record.js";
import type { BotRuntime } from "./runtime.js";
import { RETAIN_FINAL_MS, TradeBook, type TradeHost } from "./trades.js";

/** Max orders in one `POST /orders` (a venue limit). */
export const MAX_BATCH = 15;
/** Max ids in one `DELETE /orders`. */
export const MAX_CANCEL_BATCH = 60;
/** Cancel refusals meaning the order is no longer on the venue's book (`order can't be found - already canceled or matched`). */
const GONE_ON_VENUE = /can't be found|already cancel+ed|already matched/i;
/** The unknown procedure resends only within this age of the decision: an older one is a bet on an old price. */
export const RESEND_WINDOW_MS = 1_000;
/** Poll delays of the unknown procedure. */
export const POLL_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000] as const;
/** The final GET of the unknown procedure is repeated this many times when the venue answers it with an error. */
export const FINAL_CHECK_RETRIES = 3;
/** A failed cancel request is retried this many times, or without limit for a halted bot (see `retryCancel`). */
export const CANCEL_RETRIES = 3;
/** Backoff of those retries: 250 ms × 2ⁿ, at most this. */
const CANCEL_RETRY_MAX_MS = 8_000;
/** After an accepted cancel: how long to wait for the order's CANCELLATION event before asking for its record, then again. */
export const CONFIRM_DELAYS_MS = [300, 1_000, 2_000, 4_000, 8_000] as const;
/** The final `onOrderUpdate` is sent after this long even when matched shares are still unbooked. */
export const FINAL_FALLBACK_MS = 10_000;
/** A prepared handle lives this long. */
export const PREPARED_TTL_MS = 600_000;

export const REASON_RATE_LIMITED = "Rate limited";
export const REASON_NETWORK = "Network error";
export const REASON_NO_HANDLE = "Unknown or expired prepared order";
export const REASON_NO_ACCOUNT = "Account is not connected";
/** The venue refuses an order that would meet a resting order of the same account (another bot's). */
export const REASON_SELF_TRADE = "self-trade: would cross own resting order";

export interface RouterConfig {
  /** `ORDER_QUEUE_TIMEOUT_MS`: an order that waited longer for the rate limiter is rejected, not sent late. */
  orderQueueTimeoutMs: number;
  /** `UNKNOWN_WINDOW_MS`: how long an order of unknown outcome is polled before it is cancelled by id. */
  unknownWindowMs: number;
  /** How long a trade of our API key waits for its order to be signed / indexed. */
  pendingAttributionMs: number;
}

export const DEFAULT_ROUTER_CONFIG: RouterConfig = {
  orderQueueTimeoutMs: 500,
  unknownWindowMs: 30_000,
  pendingAttributionMs: 10_000,
};

export interface OrderQuery {
  /** `GET /data/order/{id}` of an account (`null` = the venue does not know it). */
  order(accountId: string, orderId: string): Promise<VenueOrder | null>;
  /**
   * Looks for the account's orders without an id (`lostOrders`) among its open orders and trades and passes what it
   * finds to `identify`. Resolves only when both were read; absent = there is nobody to ask.
   */
  findLost?(accountId: string): Promise<void>;
}

/** The venue did not say anything about the order: it was not reached, throttled us, or restarts. */
function isUnanswered(err: unknown): boolean {
  return isVenueError(err) && (err.kind === "network" || err.kind === "rate_limit" || err.kind === "restart");
}

export interface RouterHost extends TradeHost {
  /** A paper account's execution callbacks wait here for the live work (absent: run at once). */
  readonly paperLane?: PaperLane;
  readonly pool: ExecutionPool;
  readonly venue: OrderQuery;
  readonly config: RouterConfig;
  mono(): bigint;
  limiter(accountId: string): AccountRateLimiter | undefined;
  gateEnv(rt: BotRuntime): GateEnv;
  /** The account's (paper) venue restarts: cancels wait, unknown orders are not re-sent. */
  suspended?(accountId: string): boolean;
  /** Latency segments of the order path. */
  readonly latency?: LatencySink;
  /** The kind of the account's venue (`astra_exchange_rtt_seconds` is live only). Absent = live. */
  accountKind?(accountId: string): "live" | "paper" | undefined;
  /** One venue request's round trip, `astra_venue_rtt_seconds{venue, op}`. */
  venueRtt?(accountId: string, op: RttOp, ns: bigint): void;
  /** `astra_orders_total`, `astra_rate_limit_wait_seconds`. */
  readonly metrics?: EngineMetrics;
}

const CANCELLED_BY_EXCHANGE = "cancelled by exchange";

/** Router-side state of an order that the `EngineOrder` record does not carry. */
interface Tracked {
  o: EngineOrder;
  rt: BotRuntime;
  /** Why a cancel was asked (`Cancelled order … (why)`). */
  why: string | null;
  /** Handed to the pool (`pending_submit` orders before that are still local). */
  sent: boolean;
  /** Loaded at start-up (`adopt`), not placed by this process. */
  adopted: boolean;
  resent: boolean;
  /** Pre-signed handle (= `o.id`) to send with `submitPrepared`. */
  prepared: boolean;
  finalSent: boolean;
  /** Final GETs of the unknown procedure the venue answered with an error. */
  finalRetries: number;
  /** `Cancelled order …` already logged. */
  cancelLogged: boolean;
  /** Monotonic ns the risk gate passed (`gate_to_send`). */
  tGate: bigint;
  timer: TimerHandle | null;
  finalTimer: TimerHandle | null;
}

interface Prepared {
  rt: BotRuntime;
  intent: OrderIntent;
  createdAt: number;
  state: "pending" | "ready" | "failed";
}

interface Outbox {
  t: Tracked;
  closing: boolean;
}

/** Handed to a worker that died before it reported the signature, and its journal could not be read. */
function isLost(o: EngineOrder): boolean {
  return o.status === "unknown" && o.exchangeOrderId === null;
}

/** Progress rank of the non-final statuses derived from quantities. */
const RANK: Partial<Record<EngineOrderStatus, number>> = { open: 1, partially_filled: 2 };

export class OrderRouter {
  /** Orders the router knows by clientOrderId (non-final + recently final). */
  private readonly byClient = new Map<string, Tracked>();
  /** By exchange order id (lower-case hash). */
  private readonly byExchange = new Map<string, Tracked>();
  private readonly outbox = new Map<string, Outbox[]>();
  private readonly prepared = new Map<string, Prepared>();
  /** Cancels held while the account's (paper) venue restarts, by account → clientOrderId. */
  private readonly parked = new Map<string, Map<string, Tracked>>();
  /** Trades booked as fills of the orders. */
  readonly trades: TradeBook<Tracked>;
  private readonly callbacks: SubmitCallbacks;
  /** A paper account's: through the paper lane. */
  private readonly paperCallbacks: SubmitCallbacks;

  constructor(private readonly host: RouterHost) {
    this.trades = new TradeBook(host, {
      find: (exchangeOrderId) => this.byExchange.get(exchangeOrderId),
      searching: (accountId) => this.lostOrders(accountId).length > 0,
      reached: (t) => this.markAcked(t, true),
      matched: ({ o }) => {
        if (o.type === "LIMIT" && !isFinalStatus(o.status)) this.setStatus(o, quantityStatus(o));
      },
      booked: (t) => {
        const { o, rt } = t;
        // A MARKET order ends `filled` / `cancelled` on its answer or poll; it never reports `partially_filled`.
        if (!isFinalStatus(o.status) && o.status !== "pending_submit" && o.type !== "MARKET")
          this.notify(rt, o, "partially_filled");
        this.changed(t);
      },
    });
    this.callbacks = {
      onSigned: (m) => this.onSigned(m),
      onResult: (outs, t, rl) => this.onResults(outs, t, rl),
    };
    const lane = host.paperLane;
    this.paperCallbacks = lane
      ? {
          onSigned: (m) => lane.run(() => this.onSigned(m)),
          onResult: (outs, t, rl) => lane.run(() => this.onResults(outs, t, rl)),
        }
      : this.callbacks;
    host.pool.onWorkerLost((ids) => {
      const lost = (id: string) => {
        const t = this.byClient.get(id);
        if (t && !isFinalStatus(t.o.status)) this.unknown(t);
      };
      // A paper order's results queued in the lane before the loss go first.
      for (const id of ids) this.inLane(this.byClient.get(id)?.o.accountId, () => lost(id));
    });
  }

  /** `fn` of a paper account in the paper lane (live work first), a live account's at once. */
  private inLane(accountId: string | undefined, fn: () => void): void {
    const lane = this.host.paperLane;
    if (lane && accountId !== undefined && this.host.accountKind?.(accountId) === "paper") lane.run(fn);
    else fn();
  }

  private callbacksFor(accountId: string): SubmitCallbacks {
    return this.host.accountKind?.(accountId) === "paper" ? this.paperCallbacks : this.callbacks;
  }

  /* ================================================================ lookups */

  order(clientOrderId: string): EngineOrder | undefined {
    return this.byClient.get(clientOrderId)?.o;
  }

  /** Orders queued in the outbox of a bot (tests). */
  queued(botId: string): number {
    return this.outbox.get(botId)?.length ?? 0;
  }

  /** Orders of the account handed to the venue and not answered yet (drained before a recovery reconciliation). */
  inFlight(accountId: string): number {
    let n = 0;
    for (const t of this.byClient.values())
      if (t.o.accountId === accountId && t.sent && t.o.status === "pending_submit") n++;
    return n;
  }

  /**
   * The account's (paper) venue is back and the recovery reconciliation ran. Held cancels are sent again for
   * the orders it left non-final (after a restart longer than the dead-man window the venue cancelled them and
   * the run finalized them, so nothing is re-sent).
   */
  resumed(accountId: string): void {
    const held = this.parked.get(accountId);
    this.parked.delete(accountId);
    if (!held) return;
    const still = [...held.values()].filter((t) => t.o.status === "pending_cancel");
    for (let i = 0; i < still.length; i += MAX_CANCEL_BATCH) {
      const chunk = still.slice(i, i + MAX_CANCEL_BATCH);
      this.sendCancel(chunk[0]!.rt, chunk);
    }
  }

  private park(accountId: string, ts: readonly Tracked[]): void {
    let held = this.parked.get(accountId);
    if (!held) this.parked.set(accountId, (held = new Map()));
    for (const t of ts) held.set(t.o.id, t);
  }

  /** Registers an order loaded at start-up (the first reconciliation completes its state). */
  adopt(rt: BotRuntime, o: EngineOrder): void {
    const t = this.track(rt, o);
    t.sent = o.submittedAt !== null;
    t.adopted = true;
    if (o.exchangeOrderId) this.index(t);
  }

  /* ================================================================ placing */

  /**
   * Risk gate + reserve + outbox. Returns the clientOrderId (also for a rejected intent). `closing` marks a closing
   * SELL of the platform: priority lane, gate exceptions of that action.
   */
  place(rt: BotRuntime, intent: OrderIntent, closing: CloseAction | null = null, id?: string): string {
    const h = this.host;
    const tDecision = h.mono();
    const gate = checkOrder(h.gateEnv(rt), intent, closing);
    if (gate === R.schedule) return this.scheduleReject(rt, intent, id ?? h.newId(), tDecision);
    if (!gate.ok) {
      const o = this.refused(rt, intent, id ?? h.newId(), tDecision);
      o.rejectReason = gate.reason;
      o.closedAt = o.createdAt;
      h.metrics?.order("rejected");
      const t = this.track(rt, o);
      h.log(rt.id, "WARN", "RISK", `Order rejected: ${lcFirst(gate.reason)}`, {
        clientOrderId: o.id,
        check: gate.check,
      });
      this.changed(t);
      return o.id;
    }
    const tGate = h.mono();
    h.latency?.record("place_to_gate", tGate - tDecision, rt.id);
    const o = acceptedOrder(rt, h.market(gate.tokenId)!, gate, closing !== null, {
      id: id ?? h.newId(),
      createdAt: h.now(),
      tDecisionNs: tDecision,
    });
    if (gate.snapped) {
      h.log(rt.id, "DEBUG", "ORDER", `Price snapped to tick: ${gate.snapped.from} → ${gate.snapped.to}`, {
        clientOrderId: o.id,
      });
    }
    const t = this.track(rt, o);
    t.tGate = tGate;
    this.changed(t);
    let box = this.outbox.get(rt.id);
    if (!box) this.outbox.set(rt.id, (box = []));
    box.push({ t, closing: closing !== null });
    return o.id;
  }

  /**
   * A BUY outside the bot's trading schedule: expected and frequent (a strategy retries every few seconds
   * through a blocked window), so it is quiet — like the no-handle path of `submit`, no order row, no RISK log, no
   * activity; only the strategy is told (its backoff works as for any reject) and the counters count it. The
   * strategy's own INFO / WARN lines for the rest of this callback and of the rejection delivery go to DEBUG.
   */
  private scheduleReject(rt: BotRuntime, intent: OrderIntent, id: string, tDecision: bigint): string {
    const o = this.refused(rt, intent, id, tDecision);
    o.rejectReason = R.schedule.reason;
    o.closedAt = o.createdAt;
    this.host.metrics?.order("rejected_schedule");
    rt.scheduleBlocked++;
    rt.quiet = true;
    this.notify(rt, o, "rejected", R.schedule.reason, true);
    return id;
  }

  /** Pre-signs an intent. The handle becomes the clientOrderId of the order `submit` places. */
  prepare(rt: BotRuntime, intent: OrderIntent): string {
    const h = this.host;
    const handle = h.newId();
    const p: Prepared = { rt, intent, createdAt: h.now(), state: "pending" };
    this.prepared.set(handle, p);
    h.scheduler.after(PREPARED_TTL_MS, () => {
      if (this.prepared.get(handle) === p) this.prepared.delete(handle);
    });
    const market = h.market(intent.tokenId);
    const norm = market ? normalizeIntent(intent, market, h.now(), null) : null;
    if (!market || !norm || !norm.ok) {
      p.state = "failed";
      return handle;
    }
    const signed: SubmitIntent = {
      clientOrderId: handle,
      botId: rt.id,
      accountId: rt.state.accountId,
      tokenId: norm.tokenId,
      side: norm.side,
      kind: norm.type === "MARKET" ? "market" : "limit",
      priceMicros: norm.price,
      sizeMicros: norm.amount ?? norm.size,
      tif: norm.tif,
      postOnly: norm.postOnly,
      negRisk: market.negRisk,
      tick: market.tick,
      expiration: norm.expiration,
      tDecisionNs: h.mono(),
    };
    h.pool.prepare(handle, signed, {
      onPrepared: () => {
        if (p.state === "pending") p.state = "ready";
      },
      onError: () => {
        p.state = "failed";
      },
    });
    return handle;
  }

  /** Places a prepared intent; an unknown / expired handle → `onOrderUpdate(rejected)`. */
  submit(rt: BotRuntime, handle: string): string {
    const h = this.host;
    const p = this.prepared.get(handle);
    this.prepared.delete(handle);
    if (!p || p.rt !== rt || h.now() - p.createdAt >= PREPARED_TTL_MS) {
      const id = h.newId();
      const o = this.refused(rt, null, id, h.mono());
      o.rejectReason = REASON_NO_HANDLE;
      o.closedAt = o.createdAt;
      h.metrics?.order("rejected");
      h.log(rt.id, "WARN", "RISK", `Order rejected: ${lcFirst(REASON_NO_HANDLE)}`, { handle });
      // Nothing of it is persisted: there is no order to show, only the strategy is told.
      this.notify(rt, o, "rejected", REASON_NO_HANDLE);
      return id;
    }
    const id = this.place(rt, p.intent, null, handle);
    const t = this.byClient.get(id);
    // A handle that is not signed yet (or failed) is signed again by `submit`.
    if (t && p.state === "ready") t.prepared = true;
    return id;
  }

  /** Sends the bot's outbox through the rate limiter. */
  flush(rt: BotRuntime): void {
    const box = this.outbox.get(rt.id);
    if (!box || box.length === 0) return;
    this.outbox.delete(rt.id);
    const halted = rt.state.halted;
    let prio: Tracked[] | null = null;
    let normal: Tracked[] | null = null;
    for (const { t, closing } of box) {
      if (t.o.status !== "pending_submit" || t.sent) continue;
      // The bot was halted after the intent (error in the same callback, pause): nothing of it is sent.
      if (halted && !closing) {
        this.reject(t, "Bot is halted", "RISK");
        continue;
      }
      if (t.prepared) {
        this.request(t.rt, [t], closing ? "priority" : "normal");
        continue;
      }
      if (closing) (prio ??= []).push(t);
      else (normal ??= []).push(t);
    }
    if (prio)
      for (let i = 0; i < prio.length; i += MAX_BATCH) this.request(rt, prio.slice(i, i + MAX_BATCH), "priority");
    if (normal)
      for (let i = 0; i < normal.length; i += MAX_BATCH) this.request(rt, normal.slice(i, i + MAX_BATCH), "normal");
  }

  private request(rt: BotRuntime, ts: Tracked[], lane: "priority" | "normal"): void {
    const h = this.host;
    const limiter = h.limiter(rt.state.accountId);
    if (!limiter) {
      for (const t of ts) this.reject(t, REASON_NO_ACCOUNT, "RISK");
      return;
    }
    const t0 = h.mono();
    limiter.request({
      botId: rt.id,
      bucket: "order",
      cost: ts.length,
      lane,
      deadlineMs: h.now() + h.config.orderQueueTimeoutMs,
      run: () => {
        h.metrics?.rateLimitWait(Number(h.mono() - t0) / 1e6);
        this.send(rt, ts);
      },
      expire: () => {
        for (const t of ts) if (t.o.status === "pending_submit" && !t.sent) this.reject(t, REASON_RATE_LIMITED, "RISK");
      },
    });
  }

  private send(rt: BotRuntime, ts: Tracked[]): void {
    const h = this.host;
    const market = (t: Tracked) => h.market(t.o.tokenId);
    const intents: SubmitIntent[] = [];
    const now = h.now();
    const cb = this.callbacksFor(rt.state.accountId);
    for (const t of ts) {
      // Cancelled locally while queued.
      if (t.o.status !== "pending_submit" || t.sent) continue;
      const m = market(t);
      if (!m) {
        this.reject(t, "Unknown market", "RISK");
        continue;
      }
      t.sent = true;
      t.o.submittedAt = now;
      const intent = submitIntent(t.o, m);
      h.metrics?.order("submitted");
      if (t.prepared && h.pool.submitPrepared(t.o.id, intent, cb)) continue;
      intents.push(intent);
    }
    if (intents.length > 0) h.pool.submit(intents, cb);
  }

  /* ================================================================ execution callbacks */

  private onSigned(m: SignedMsg): void {
    const t = this.byClient.get(m.clientOrderId);
    if (!t) return;
    const o = t.o;
    o.exchangeOrderId = m.orderHash.toLowerCase();
    o.salt = m.salt;
    o.signedTs = m.signedTs;
    this.index(t);
    this.persistOrder(t);
    this.trades.retryPending(o.exchangeOrderId);
  }

  private onResults(outs: SubmitOutcome[], tm: ExecTimings, rl: RateLimitInfo | null): void {
    const h = this.host;
    let observed = false;
    let rttDone = false;
    for (const out of outs) {
      const t = this.byClient.get(out.clientOrderId);
      if (!t) continue;
      if (!observed && rl) {
        observed = true;
        h.limiter(t.o.accountId)?.observe("order", rl);
      }
      const o = t.o;
      if (tm.tSentNs > 0n) o.tSentNs = tm.tSentNs;
      if (tm.tRespNs > 0n) o.tAckNs = tm.tRespNs;
      const lat = h.latency;
      if (lat && tm.tSentNs > 0n) {
        if (t.tGate > 0n) lat.record("gate_to_send", tm.tSentNs - t.tGate, o.botId);
        if (tm.tRespNs > 0n && h.accountKind?.(o.accountId) !== "paper")
          lat.exchangeRtt("order", tm.tRespNs - tm.tSentNs);
      }
      // One round trip per request, classified by what the venue did with its first order.
      if (!rttDone && h.venueRtt && tm.tSentNs > 0n && tm.tRespNs > tm.tSentNs && out.ok && out.result.ok) {
        rttDone = true;
        h.venueRtt(o.accountId, rttOpOf(o, out.result.status, h.market(o.tokenId)), tm.tRespNs - tm.tSentNs);
      }
      if (out.ok && out.result.ok) this.acked(t, out.result);
      else if (!out.ok && out.lost) this.unknown(t);
      else if (out.ok) this.venueRejected(t, out.result.error, out.result.errorMsg);
      else this.venueRejected(t, out.error, out.error.message);
      if (lat && tm.tRespNs > 0n) lat.record("ack_to_event", h.mono() - tm.tRespNs, o.botId);
    }
  }

  private acked(t: Tracked, r: SubmitResult): void {
    const o = t.o;
    if (isFinalStatus(o.status)) return;
    if (r.orderId && !o.exchangeOrderId) {
      o.exchangeOrderId = r.orderId.toLowerCase();
      this.index(t);
    }
    const matched = (o.side === "BUY" ? r.takingAmount : r.makingAmount) ?? 0n;
    const unclear = r.status === "unmatched" || (r.status === "matched" && matched === 0n && o.venueMatched === 0n);
    if (o.type === "MARKET" && unclear) {
      // On the venue, but the answer does not say how it ended (`unmatched` = a taker delay, or no amounts): ask.
      this.markAcked(t, true);
      this.changed(t);
      this.poll(t, 0);
      return;
    }
    this.markAcked(t);
    switch (r.status) {
      case "matched":
        o.venueMatched = max(o.venueMatched, matched);
        this.setStatus(o, o.type === "MARKET" ? "filled" : quantityStatus(o));
        break;
      case "delayed":
        o.delayed = true;
        this.setStatus(o, "open");
        break;
      case "unmatched":
        this.setStatus(o, "open");
        break;
      default:
        this.setStatus(o, o.type === "MARKET" ? "cancelled" : quantityStatus(o));
    }
    if (o.status === "cancelled" && o.type === "MARKET") t.why ??= "not filled";
    this.changed(t);
    this.issueQueuedCancel(t);
  }

  /**
   * First sign of life of the order on the venue: `accepted` + the `Placed` log. `unresolved` keeps the status when
   * the sign (a trade, an answer without a result) does not say how the order ended: an `unknown` / `pending_submit`
   * order then still waits for its HTTP answer or the poll (a MARKET order is never left `open`).
   */
  private markAcked(t: Tracked, unresolved = false): void {
    const o = t.o;
    if (o.ackedAt !== null) return;
    o.ackedAt = this.host.now();
    if (!unresolved && (o.status === "pending_submit" || o.status === "unknown" || o.status === "reconciling"))
      o.status = "open";
    this.host.log(o.botId, "INFO", "ORDER", placedText(o, o.exchangeOrderId ?? o.id), {
      clientOrderId: o.id,
      exchangeOrderId: o.exchangeOrderId,
    });
    this.notify(t.rt, o, "accepted");
  }

  private venueRejected(t: Tracked, err: VenueError | null, text: string): void {
    const o = t.o;
    if (isFinalStatus(o.status)) return;
    const msg = err?.message || text || "unknown error";
    if (err?.kind === "rate_limit" && err.retryAfterMs !== null)
      this.host.limiter(o.accountId)?.retryAfter(err.retryAfterMs);
    // A refused resend says nothing about the first copy, which may rest or have matched (a duplicate, or its balance
    // is what this copy lacks): the state comes from the poll or the user channel.
    if (t.resent) {
      if (this.unresolved(t) && !t.timer) this.poll(t, 0);
      return;
    }
    if (err?.kind === "fok_killed") {
      t.why = "not filled";
      this.setStatus(o, "cancelled");
      this.changed(t);
      return;
    }
    this.reject(
      t,
      err?.kind === "rate_limit" ? REASON_RATE_LIMITED : err?.reason === "self_trade" ? REASON_SELF_TRADE : msg,
      "ORDER",
    );
  }

  /** Final `rejected` (never on the venue). */
  private reject(t: Tracked, reason: string, category: "RISK" | "ORDER"): void {
    const o = t.o;
    if (isFinalStatus(o.status)) return;
    o.status = "rejected";
    o.statusBeforeCancel = null;
    o.rejectReason = reason;
    this.host.metrics?.order("rejected");
    this.host.log(
      o.botId,
      "WARN",
      category,
      category === "RISK" ? `Order rejected: ${lcFirst(reason)}` : `Order rejected by exchange: ${reason}`,
      { clientOrderId: o.id },
    );
    this.changed(t);
  }

  /* ================================================================ unknown procedure */

  private unknown(t: Tracked): void {
    const h = this.host;
    const o = t.o;
    if (isFinalStatus(o.status)) return;
    if (o.status === "pending_cancel") o.statusBeforeCancel = "unknown";
    else o.status = "unknown";
    this.changed(t);
    if (!o.exchangeOrderId)
      h.log(
        o.botId,
        "WARN",
        "ORDER",
        `Order ${shortHash(o.id)} was in flight when its execution worker died and may be live: looking for it among the account's orders and trades`,
        { clientOrderId: o.id },
      );
    const limiter = h.limiter(o.accountId);
    const age = h.mono() - o.tDecisionNs;
    const young = age >= 0n && age < BigInt(RESEND_WINDOW_MS) * 1_000_000n;
    // No re-send into a restarting venue; the recovery run settles the order.
    const suspended = h.suspended?.(o.accountId) === true;
    if (!t.resent && young && !suspended && !t.rt.state.halted && limiter && o.signedTs !== null) {
      t.resent = true;
      limiter.request({
        botId: o.botId,
        bucket: "order",
        cost: 1,
        lane: o.closing ? "priority" : "normal",
        deadlineMs: h.now() + h.config.orderQueueTimeoutMs,
        run: () => {
          if (isFinalStatus(o.status)) return;
          // Halted while the resend waited for the limiter: a halted bot sends nothing, the first copy is looked up.
          if (t.rt.state.halted || h.suspended?.(o.accountId)) this.poll(t, 0);
          else h.pool.resend(o.accountId, o.botId, o.id, this.callbacksFor(o.accountId));
        },
        expire: () => this.poll(t, 0),
      });
      return;
    }
    this.poll(t, 0);
  }

  private poll(t: Tracked, attempt: number): void {
    const h = this.host;
    h.scheduler.cancel(t.timer);
    const o = t.o;
    const started = o.submittedAt ?? o.createdAt;
    const delay = POLL_DELAYS_MS[Math.min(attempt, POLL_DELAYS_MS.length - 1)]!;
    const last = h.now() + delay - started >= h.config.unknownWindowMs;
    t.timer = h.scheduler.after(delay, () => {
      t.timer = null;
      if (!this.unresolved(t)) return;
      // The venue restarts: wait for it (the recovery run finalizes what it never saw).
      if (h.suspended?.(o.accountId)) {
        this.poll(t, attempt);
        return;
      }
      if (!o.exchangeOrderId) {
        this.lookForLost(t, attempt, last);
        return;
      }
      if (last) {
        this.finalCheck(t);
        return;
      }
      h.venue.order(o.accountId, o.exchangeOrderId).then(
        (v) => {
          if (!this.unresolved(t)) return;
          if (v) this.applyVenue(t, v.status, v.sizeMatched);
          if (this.unresolved(t)) this.poll(t, attempt + 1);
        },
        () => {
          if (this.unresolved(t)) this.poll(t, attempt + 1);
        },
      );
    });
  }

  /**
   * The order's id was lost with its worker: no signature was reported and the journal cannot be read. Nothing says that
   * it was not sent (an outcome that does say so rejects the order at once), so it keeps its reserve while the account's
   * open orders and trades are searched for it. The end is bounded like `finalCheck`: after the window one complete
   * search without a match, or `FINAL_CHECK_RETRIES` more errors that are not an outage.
   */
  private lookForLost(t: Tracked, attempt: number, last: boolean): void {
    const o = t.o;
    const search =
      this.host.venue.findLost?.(o.accountId) ?? Promise.reject(new Error("the account's orders cannot be searched"));
    search.then(
      () => {
        if (!this.unresolved(t)) return;
        if (o.exchangeOrderId || !last) this.poll(t, attempt + 1);
        else this.endLost(t, "the account has no open order or trade that fits it");
      },
      (err: unknown) => {
        if (!this.unresolved(t)) return;
        if (o.exchangeOrderId || !last || isUnanswered(err) || t.finalRetries++ < FINAL_CHECK_RETRIES)
          this.poll(t, attempt + 1);
        else
          this.endLost(t, `the exchange could not be searched (${err instanceof Error ? err.message : String(err)})`);
      },
    );
  }

  /** An order without an id that was not found: treated as never placed. This is not proven, so it is an ERROR. */
  private endLost(t: Tracked, why: string): void {
    const o = t.o;
    this.host.log(
      o.botId,
      "ERROR",
      "ORDER",
      `Order ${shortHash(o.id)} was lost with its execution worker and ${why}: treated as never placed. Check the account's open orders and positions on Polymarket.`,
      { clientOrderId: o.id },
    );
    this.reject(t, REASON_NETWORK, "ORDER");
  }

  /** `unknown`, or a MARKET order still `pending_submit` after an answer that does not say how it ended. */
  private unresolved(t: Tracked): boolean {
    const s = t.o.status === "pending_cancel" ? t.o.statusBeforeCancel : t.o.status;
    return s === "unknown" || (s === "pending_submit" && t.sent);
  }

  /**
   * End of the window: cancel by id, then one last GET. An order the venue does not know was never placed (or is over).
   * While the venue cannot be reached nothing is known, so the order keeps its reserve and the check is repeated; a
   * venue that answers with an error is asked `FINAL_CHECK_RETRIES` more times.
   */
  private finalCheck(t: Tracked): void {
    const h = this.host;
    const o = t.o;
    const id = o.exchangeOrderId!;
    const last = () =>
      h.venue.order(o.accountId, id).then(
        (v) => {
          if (!this.unresolved(t)) return;
          if (v) this.applyVenue(t, v.status, v.sizeMatched);
          if (this.unresolved(t)) this.reconcile(o.id, null);
        },
        (err: unknown) => {
          if (!this.unresolved(t)) return;
          if (isUnanswered(err) || t.finalRetries++ < FINAL_CHECK_RETRIES) this.poll(t, POLL_DELAYS_MS.length - 1);
          else this.reject(t, REASON_NETWORK, "ORDER");
        },
      );
    const limiter = h.limiter(o.accountId);
    if (!limiter) {
      void last();
      return;
    }
    limiter.request({
      botId: o.botId,
      bucket: "cancel",
      cost: 1,
      lane: "priority",
      deadlineMs: null,
      run: () => h.pool.cancel(o.accountId, o.botId, [id], () => this.inLane(o.accountId, () => void last())),
      expire: () => void last(),
    });
  }

  /** A venue status (REST order or WS event) applied to our order. */
  private applyVenue(t: Tracked, status: VenueOrderStatus, sizeMatched: bigint | null): void {
    const o = t.o;
    if (sizeMatched !== null) o.venueMatched = max(o.venueMatched, sizeMatched);
    if (isFinalStatus(o.status)) {
      this.changed(t);
      return;
    }
    switch (status) {
      case "live":
        this.markAcked(t);
        o.delayed = false;
        this.setStatus(o, quantityStatus(o));
        break;
      case "matched":
        this.markAcked(t);
        o.delayed = false;
        this.setStatus(o, o.type === "MARKET" || o.venueMatched >= o.size ? "filled" : quantityStatus(o));
        break;
      case "delayed":
        this.markAcked(t);
        o.delayed = true;
        this.setStatus(o, quantityStatus(o));
        break;
      case "unmatched":
        this.markAcked(t);
        if (o.type === "MARKET") {
          t.why ??= "not filled";
          this.setStatus(o, "cancelled");
        } else {
          o.delayed = false;
          this.setStatus(o, quantityStatus(o));
        }
        break;
      case "cancelled":
        this.markAcked(t);
        // Not asked by us (dead-man switch, market close, or no visible reason): WARN, not INFO.
        t.why ??= CANCELLED_BY_EXCHANGE;
        this.setStatus(o, "cancelled");
        break;
      default:
        return;
    }
    this.changed(t);
    this.issueQueuedCancel(t);
  }

  /* ================================================================ cancels */

  /** Cancels one order of the bot by clientOrderId (no-op for unknown / final / already cancelling orders). */
  cancel(rt: BotRuntime, clientOrderId: string, why = "cancelled by strategy"): void {
    const t = this.byClient.get(clientOrderId);
    if (!t || t.rt !== rt) return;
    const batch = this.cancelOne(t, why);
    if (batch) this.sendCancel(rt, [t]);
  }

  /** Cancels every live order of the bot (optionally of one token), by id: a cancel-all would hit other bots' orders. */
  cancelAll(rt: BotRuntime, tokenId: string | undefined, why = "cancelled by strategy"): void {
    const out: Tracked[] = [];
    for (const o of rt.state.orders.values()) {
      if (tokenId !== undefined && o.tokenId !== tokenId) continue;
      const t = this.byClient.get(o.id);
      if (t && this.cancelOne(t, why)) out.push(t);
    }
    for (let i = 0; i < out.length; i += MAX_CANCEL_BATCH) this.sendCancel(rt, out.slice(i, i + MAX_CANCEL_BATCH));
  }

  /** Cancels every live BUY of the bot (a trading-schedule block starts); positions and SELLs stay. */
  cancelBuys(rt: BotRuntime, why: string): void {
    const out: Tracked[] = [];
    for (const o of [...rt.state.orders.values()]) {
      if (o.side !== "BUY") continue;
      const t = this.byClient.get(o.id);
      if (t && this.cancelOne(t, why)) out.push(t);
    }
    for (let i = 0; i < out.length; i += MAX_CANCEL_BATCH) this.sendCancel(rt, out.slice(i, i + MAX_CANCEL_BATCH));
  }

  /**
   * Cancels every live order of several bots of one account in shared `DELETE /orders` batches of ≤ 60 ids (kill
   * switch), each order keeping its bot's reason.
   */
  cancelMany(entries: readonly { rt: BotRuntime; why: string }[]): void {
    const out: Tracked[] = [];
    for (const { rt, why } of entries) {
      for (const o of rt.state.orders.values()) {
        const t = this.byClient.get(o.id);
        if (t && this.cancelOne(t, why)) out.push(t);
      }
    }
    for (let i = 0; i < out.length; i += MAX_CANCEL_BATCH) {
      const chunk = out.slice(i, i + MAX_CANCEL_BATCH);
      this.sendCancel(chunk[0]!.rt, chunk);
    }
  }

  /** Orders of the bot that are not final (incl. unsent ones). */
  liveOrders(rt: BotRuntime): number {
    let n = 0;
    for (const o of rt.state.orders.values()) if (!isFinalStatus(o.status)) n++;
    return n;
  }

  /** Local part of a cancel; `true` → it needs a venue cancel now. */
  private cancelOne(t: Tracked, why: string): boolean {
    const o = t.o;
    if (isFinalStatus(o.status) || o.status === "pending_cancel") return false;
    t.why = why;
    if (o.status === "pending_submit" && !t.sent) {
      this.setStatus(o, "cancelled");
      this.changed(t);
      return false;
    }
    if (o.ackedAt === null || o.delayed || !o.exchangeOrderId || o.status === "unknown") {
      o.cancelQueued = true;
      return false;
    }
    return true;
  }

  private issueQueuedCancel(t: Tracked): void {
    const o = t.o;
    if (!o.cancelQueued || o.delayed || o.ackedAt === null || !o.exchangeOrderId) return;
    o.cancelQueued = false;
    if (isFinalStatus(o.status) || o.status === "pending_cancel") return;
    this.sendCancel(t.rt, [t]);
  }

  private sendCancel(rt: BotRuntime, ts: Tracked[], attempt = 0): void {
    const h = this.host;
    const accountId = rt.state.accountId;
    for (const t of ts) {
      if (t.o.status !== "pending_cancel") {
        t.o.statusBeforeCancel = t.o.status;
        t.o.status = "pending_cancel";
      }
    }
    // Cancels wait for the restarting venue (`resumed`).
    if (h.suspended?.(accountId)) {
      this.park(accountId, ts);
      return;
    }
    const limiter = h.limiter(accountId);
    if (!limiter) {
      for (const t of ts) this.restore(t, REASON_NO_ACCOUNT);
      return;
    }
    const ids = ts.map((t) => t.o.exchangeOrderId!);
    const t0 = h.mono();
    limiter.request({
      botId: rt.id,
      bucket: "cancel",
      cost: ts.length,
      lane: "priority",
      deadlineMs: null,
      run: () => {
        h.metrics?.rateLimitWait(Number(h.mono() - t0) / 1e6);
        h.pool.cancel(accountId, rt.id, ids, (out) =>
          this.inLane(accountId, () => this.onCancel(rt, ts, out, attempt)),
        );
      },
      expire: () => {
        for (const t of ts) this.restore(t, "cancel expired");
      },
    });
  }

  private onCancel(rt: BotRuntime, ts: Tracked[], out: CancelOutcome, attempt: number): void {
    const h = this.host;
    if (out.rateLimit) h.limiter(rt.state.accountId)?.observe("cancel", out.rateLimit);
    if (out.ok && h.venueRtt && out.timings.tSentNs > 0n && out.timings.tRespNs > out.timings.tSentNs) {
      h.venueRtt(rt.state.accountId, "cancel", out.timings.tRespNs - out.timings.tSentNs);
    }
    if (!out.ok || !out.result) {
      const live = ts.filter((t) => t.o.status === "pending_cancel");
      if (live.length === 0) return;
      if (h.suspended?.(rt.state.accountId)) {
        this.park(rt.state.accountId, live);
        return;
      }
      this.retryCancel(rt, live, out.error, attempt);
      return;
    }
    const canceled = new Set(out.result.canceled.map((id) => id.toLowerCase()));
    const refused = new Map(Object.entries(out.result.notCanceled).map(([id, why]) => [id.toLowerCase(), why]));
    for (const t of ts) {
      const id = t.o.exchangeOrderId!;
      if (canceled.has(id)) {
        if (!isFinalStatus(t.o.status)) this.confirmCancel(t, 0);
      } else if (t.o.status === "pending_cancel") {
        const why = refused.get(id) ?? "not cancelled";
        this.restore(t, why);
        if (GONE_ON_VENUE.test(why)) this.lookUp(t);
      }
    }
  }

  /**
   * The venue accepted a cancel. How much of the order had matched by then is in its CANCELLATION event; if that does
   * not come (the channel reconnects), in its record. Releasing the reserve on the answer alone would let the bot spend
   * cash that a trade still on its way has already used. While the venue cannot be reached the order keeps its reserve;
   * one that answers with an error is asked `FINAL_CHECK_RETRIES` more times.
   */
  private confirmCancel(t: Tracked, attempt: number): void {
    const h = this.host;
    const o = t.o;
    h.scheduler.cancel(t.timer);
    t.timer = h.scheduler.after(CONFIRM_DELAYS_MS[Math.min(attempt, CONFIRM_DELAYS_MS.length - 1)]!, () => {
      t.timer = null;
      if (o.status !== "pending_cancel") return;
      if (h.suspended?.(o.accountId)) {
        this.confirmCancel(t, attempt);
        return;
      }
      h.venue.order(o.accountId, o.exchangeOrderId!).then(
        (v) => {
          if (o.status !== "pending_cancel") return;
          this.reconcile(o.id, v);
          if (o.status !== "pending_cancel") return;
          // The record still shows the order on the book: it lags behind the cancel, or the cancel had no effect.
          if (attempt + 1 < CONFIRM_DELAYS_MS.length) this.confirmCancel(t, attempt + 1);
          else this.sendCancel(t.rt, [t]);
        },
        (err: unknown) => {
          if (o.status !== "pending_cancel") return;
          if (isUnanswered(err) || t.finalRetries++ < FINAL_CHECK_RETRIES) this.confirmCancel(t, attempt + 1);
          else this.reconcile(o.id, null);
        },
      );
    });
  }

  /**
   * A cancel request that failed as a whole. A running strategy sees its order open again after a few attempts and
   * decides itself; the orders of a halted bot (paused, stopped, kill switch) have nobody left to cancel them, so
   * their cancel is repeated until the venue answers.
   */
  private retryCancel(rt: BotRuntime, ts: readonly Tracked[], error: VenueError | null, attempt: number): void {
    const why = error?.message ?? "cancel failed";
    const again: Tracked[] = [];
    for (const t of ts) {
      if (attempt < CANCEL_RETRIES || t.rt.state.halted) again.push(t);
      else this.restore(t, why);
      if (attempt === CANCEL_RETRIES && t.rt.state.halted)
        this.host.log(
          t.o.botId,
          "WARN",
          "ORDER",
          `Cancel of order ${shortHash(t.o.exchangeOrderId ?? t.o.id)} failed: ${why} — trying again until it is cancelled`,
          { clientOrderId: t.o.id },
        );
    }
    if (again.length === 0) return;
    const retryMs = error?.retryAfterMs ?? Math.min(250 * 2 ** attempt, CANCEL_RETRY_MAX_MS);
    this.host.scheduler.after(retryMs, () => {
      const still = again.filter((t) => t.o.status === "pending_cancel");
      if (still.length > 0) this.sendCancel(rt, still, attempt + 1);
    });
  }

  /**
   * The venue refused a cancel because the order is no longer on its book: its record says how it ended. Without the
   * question an order that the venue counts as done a little below its size (a BUY 10 matched 9.991234 by the takers'
   * 6-decimal amounts) would stay `partially_filled` for good.
   */
  private lookUp(t: Tracked): void {
    const o = t.o;
    if (!o.exchangeOrderId) return;
    this.host.venue.order(o.accountId, o.exchangeOrderId).then(
      (v) => this.reconcile(o.id, v),
      () => undefined, // the periodic reconciliation asks again
    );
  }

  /** A cancel did not happen: back to the previous status (WS / reconciliation will correct it). */
  private restore(t: Tracked, why: string): void {
    const o = t.o;
    if (o.status !== "pending_cancel") return;
    o.status = o.statusBeforeCancel ?? "open";
    o.statusBeforeCancel = null;
    this.host.log(o.botId, "WARN", "ORDER", `Cancel of order ${shortHash(o.exchangeOrderId ?? o.id)} failed: ${why}`, {
      clientOrderId: o.id,
    });
    this.changed(t);
  }

  /* ================================================================ user channel */

  onOrder(_accountId: string, ev: UserOrderEvent): void {
    const t = this.byExchange.get(ev.id.toLowerCase());
    if (!t) return;
    // PLACEMENT / UPDATE carry the order's status; an unrecognised one still proves it is on the book.
    const status = ev.type === "CANCELLATION" ? "cancelled" : ev.status === "unknown" ? "live" : ev.status;
    this.applyVenue(t, status, ev.sizeMatched);
  }

  onTrade(accountId: string, ev: UserTradeEvent): void {
    this.trades.onTrade(accountId, ev);
  }

  /* ================================================================ reconciliation */

  /** Non-final orders of an account. */
  liveOf(accountId: string): EngineOrder[] {
    const out: EngineOrder[] = [];
    for (const t of this.byClient.values())
      if (t.o.accountId === accountId && !isFinalStatus(t.o.status)) out.push(t.o);
    return out;
  }

  /**
   * An order loaded at start-up that was never handed to the venue: it was waiting to be sent when the engine went
   * down, and nothing sends it now (a start-up run finalizes it, `listenAt` or not).
   */
  loadedUnsent(clientOrderId: string): boolean {
    const t = this.byClient.get(clientOrderId);
    return t !== undefined && t.adopted && !t.sent;
  }

  /** The order attributed to an exchange order id, if any. */
  byExchangeId(exchangeOrderId: string): EngineOrder | undefined {
    return this.byExchange.get(exchangeOrderId.toLowerCase())?.o;
  }

  /**
   * One local order against the venue: a venue record moves it on; `null` (the venue does not know
   * the hash) ends it — `cancelled` if the venue had acknowledged it once, else `rejected` (never placed).
   */
  reconcile(clientOrderId: string, v: VenueOrder | null): void {
    const t = this.byClient.get(clientOrderId);
    if (!t || isFinalStatus(t.o.status)) return;
    const o = t.o;
    if (v) {
      const before = o.status;
      this.applyVenue(t, v.status, v.sizeMatched);
      // A venue status this codebase does not map (`unknown`) still proves the order exists.
      if (o.status === before && (before === "reconciling" || before === "unknown"))
        this.applyVenue(t, "live", v.sizeMatched);
      // The venue record says MATCHED: nothing of the order rests any more, even when `size_matched` falls short of
      // the size by a remainder below the venue's precision (only orders the venue no longer lists as open are asked).
      if (v.status === "matched" && !isFinalStatus(o.status)) {
        this.setStatus(o, "filled");
        this.changed(t);
      }
      return;
    }
    if (o.ackedAt !== null) {
      t.why ??= "not found on exchange";
      this.setStatus(o, "cancelled");
      this.changed(t);
    } else if (isLost(o)) {
      this.endLost(t, "the account has no open order or trade that fits it");
    } else {
      this.reject(t, REASON_NETWORK, "ORDER");
    }
  }

  /** Orders of the account that may be live but whose id was lost with their worker, oldest first. */
  lostOrders(accountId: string): EngineOrder[] {
    return this.liveOf(accountId)
      .filter(isLost)
      .sort((a, b) => a.createdAt - b.createdAt || a.clientSeq - b.clientSeq);
  }

  /** The venue's record of an order whose id was lost: from here on it is an ordinary order. */
  identify(clientOrderId: string, v: VenueOrder): void {
    const t = this.byClient.get(clientOrderId);
    if (!t || !isLost(t.o)) return;
    const o = t.o;
    o.exchangeOrderId = v.id.toLowerCase();
    this.index(t);
    this.host.log(
      o.botId,
      "WARN",
      "ORDER",
      `Order ${shortHash(o.id)} found on the exchange as ${shortHash(o.exchangeOrderId)}`,
      { clientOrderId: o.id, exchangeOrderId: o.exchangeOrderId },
    );
    this.reconcile(o.id, v);
    this.trades.retryPending(o.exchangeOrderId);
  }

  /**
   * An order restored with attribution (journal replay): tracked, indexed, reserved, persisted; its
   * status comes from the venue record that found it.
   */
  restoreOrder(rt: BotRuntime, o: EngineOrder, v: VenueOrder | null): void {
    if (this.byClient.has(o.id)) return;
    const t = this.track(rt, o);
    t.sent = true;
    this.index(t);
    this.changed(t);
    if (v) this.reconcile(o.id, v);
    if (o.exchangeOrderId) this.trades.retryPending(o.exchangeOrderId);
  }

  /* ================================================================ status & bookkeeping */

  /** Forward-only status change; during a cancel the status to restore moves instead. */
  private setStatus(o: EngineOrder, s: EngineOrderStatus): void {
    if (isFinalStatus(o.status)) return;
    if (o.status === "pending_cancel" && !isFinalStatus(s)) {
      const cur = o.statusBeforeCancel;
      if (cur === null || (RANK[s] ?? 0) >= (RANK[cur] ?? 0)) o.statusBeforeCancel = s;
      return;
    }
    const cur = RANK[o.status];
    if (cur !== undefined && !isFinalStatus(s) && (RANK[s] ?? 0) < cur) return;
    o.status = s;
    if (isFinalStatus(s)) {
      o.statusBeforeCancel = null;
      o.cancelQueued = false;
      this.host.metrics?.order(s as "filled" | "cancelled" | "rejected");
    }
  }

  /**
   * After every change of an order: reserve, row, UI, the final notification (once every matched share is booked,
   * or after `FINAL_FALLBACK_MS`), and dropping it from the bot when nothing of it is reserved any more.
   */
  private changed(t: Tracked): void {
    const h = this.host;
    const o = t.o;
    const bot = t.rt.state;
    applyReserve(bot, o, h.market(o.tokenId) ?? NO_FEES);
    const final = isFinalStatus(o.status);
    if (final && o.closedAt === null) o.closedAt = h.now();
    this.persistOrder(t);
    h.ui.order(bot.id, o.id);
    // `reserved` and `openOrders` are bot metrics (throttled by the publisher).
    h.ui.metrics(bot.id);
    if (!final) return;
    h.scheduler.cancel(t.timer);
    t.timer = null;
    if (o.status === "cancelled" && !t.cancelLogged) {
      t.cancelLogged = true;
      const level = t.why === CANCELLED_BY_EXCHANGE ? "WARN" : "INFO";
      h.log(
        bot.id,
        level,
        "ORDER",
        `Cancelled order ${shortHash(o.exchangeOrderId ?? o.id)} (${t.why ?? "cancelled"})`,
        {
          clientOrderId: o.id,
        },
      );
    }
    if (!t.finalSent) {
      if (o.filled >= o.venueMatched) this.sendFinal(t);
      else if (!t.finalTimer) t.finalTimer = h.scheduler.after(FINAL_FALLBACK_MS, () => this.sendFinal(t));
    }
    this.drop(t);
  }

  private sendFinal(t: Tracked): void {
    if (t.finalSent) return;
    t.finalSent = true;
    this.host.scheduler.cancel(t.finalTimer);
    t.finalTimer = null;
    const o = t.o;
    const reason =
      o.status === "rejected"
        ? (o.rejectReason ?? undefined)
        : o.status === "cancelled"
          ? (t.why ?? undefined)
          : undefined;
    this.notify(t.rt, o, o.status as OrderUpdateStatus, reason);
    this.drop(t);
  }

  /** A final, notified order with nothing reserved leaves the bot (it stays addressable for late events). */
  private drop(t: Tracked): void {
    const o = t.o;
    const bot = t.rt.state;
    if (!t.finalSent || o.reservedCash !== 0n || o.reservedShares !== 0n || bot.orders.get(o.id) !== o) return;
    bot.orders.delete(o.id);
    this.host.ui.metrics(bot.id);
    this.host.scheduler.after(RETAIN_FINAL_MS, () => this.forget(t));
  }

  private forget(t: Tracked): void {
    const o = t.o;
    if (!isFinalStatus(o.status) || t.rt.state.orders.get(o.id) === o) return;
    if (this.byClient.get(o.id) === t) this.byClient.delete(o.id);
    if (o.exchangeOrderId && this.byExchange.get(o.exchangeOrderId) === t) this.byExchange.delete(o.exchangeOrderId);
  }

  private notify(rt: BotRuntime, o: EngineOrder, status: OrderUpdateStatus, reason?: string, quiet = false): void {
    const remaining = o.type === "LIMIT" && o.size > o.filled ? o.size - o.filled : 0n;
    const ev = {
      clientOrderId: o.id,
      tokenId: o.tokenId,
      side: o.side,
      status,
      filled: shares(o.filled),
      remaining: shares(remaining),
      ...(reason !== undefined ? { reason } : {}),
    };
    rt.deliver("onOrderUpdate", (i) => i.onOrderUpdate?.(ev), quiet);
  }

  private persistOrder(t: Tracked): void {
    this.host.persist.enqueue({ kind: "order", row: orderRow(t.o, this.host.now()) });
  }

  private refused(rt: BotRuntime, intent: OrderIntent | null, id: string, tDecisionNs: bigint): EngineOrder {
    const h = this.host;
    return refusedOrder(rt, intent ? h.market(intent.tokenId) : undefined, intent, {
      id,
      createdAt: h.now(),
      tDecisionNs,
    });
  }

  private track(rt: BotRuntime, o: EngineOrder): Tracked {
    const t: Tracked = {
      o,
      rt,
      why: null,
      sent: false,
      adopted: false,
      resent: false,
      prepared: false,
      finalSent: false,
      cancelLogged: false,
      tGate: 0n,
      timer: null,
      finalTimer: null,
      finalRetries: 0,
    };
    this.byClient.set(o.id, t);
    rt.state.orders.set(o.id, o);
    return t;
  }

  private index(t: Tracked): void {
    if (t.o.exchangeOrderId) this.byExchange.set(t.o.exchangeOrderId, t);
  }
}
