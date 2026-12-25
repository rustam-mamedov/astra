/**
 * Booking of fills, resolution and redeem into a position and its bot. Average cost:
 * - BUY `s` for `amount` + `fee`: `shares += s`, `cost_basis += amount + fee`, cash `−(amount + fee)`;
 * - SELL `s` for `proceeds` − `fee`: `basis_part = mulDiv(cost_basis, s, shares, halfEven)`,
 *   `realized += proceeds − fee − basis_part`, `cost_basis −= basis_part`, `shares −= s`, cash `+(proceeds − fee)`;
 * - at `shares = 0` the position closes and the bot's `closed_positions_count`, `wins_count` (lifetime realized of the
 *   position > 0) and `sum_closed_pnl` move. After a SELL `basis_part` was then the whole cost basis, exactly; a BUY
 *   gets there only by covering a shortfall (negative shares, see `reverseFill`), and what is left of the cost basis is
 *   written off into realized.
 *
 * Every operation keeps the conservation law `cash + Σ cost_basis(open) + pending_redemption == capital + realized`
 * exactly, which is what makes `total_pnl == realized + unrealized` hold for any mark (see `metrics.ts`).
 *
 * Counters mirror state: `closed_positions_count` / `wins_count` / `sum_closed_pnl` always equal the aggregates over
 * the bot's positions whose status is `closed` or `resolved`, so a reversal that reopens a closed position takes its
 * contribution back out.
 *
 * All functions validate first and then mutate the records in place; on `AccountingError` nothing has changed.
 */
import { ONE, mulDiv, notional } from "@astra/shared";
import type { BotAccounting, PositionState, Side } from "../model.js";
import { AccountingError } from "./errors.js";

/* ---------------------------------------------------------------- positions */

export type PositionInit = Pick<PositionState, "id" | "botId" | "accountId" | "marketId" | "tokenId" | "outcome">;

/** A new open position with nothing in it; the first BUY fill is booked into it with `bookFill`. */
export function openPosition(init: PositionInit, ts: number): PositionState {
  return {
    ...init,
    shares: 0n,
    costBasis: 0n,
    realizedPnl: 0n,
    status: "open",
    payout: null,
    redeemStatus: "none",
    openedAt: ts,
    closedAt: null,
  };
}

function countClosed(acct: BotAccounting, pnl: bigint, dir: 1 | -1): void {
  acct.closedPositionsCount += dir;
  if (pnl > 0n) acct.winsCount += dir;
  acct.sumClosedPnl += dir === 1 ? pnl : -pnl;
}

function close(acct: BotAccounting, pos: PositionState, ts: number): void {
  pos.status = "closed";
  pos.closedAt = ts;
  countClosed(acct, pos.realizedPnl, 1);
}

/** Moves the cost basis left on 0 shares into realized PnL: nothing can sell or resolve 0 shares later. */
function writeOffBasis(acct: BotAccounting, pos: PositionState): bigint {
  const writeOff = pos.costBasis;
  pos.costBasis = 0n;
  pos.realizedPnl -= writeOff;
  acct.realizedPnl -= writeOff;
  return writeOff;
}

/* ---------------------------------------------------------------- fills */

/** What `bookFill` needs of a fill (`FillAmounts` of `fills.ts` fits). */
export interface BookableFill {
  side: Side;
  /** Shares micros, > 0. */
  shares: bigint;
  /** USD before fee: BUY cost, SELL proceeds. */
  amount: bigint;
  fee: bigint;
}

/**
 * The deltas a booked fill applied — everything `reverseFill` needs to undo it exactly. It is derivable from the
 * `trades` row (`position_id`, `side`, `shares`, `amount`, `fee`, `realized_pnl`): see `bookedFillOf`.
 */
export interface BookedFill {
  positionId: string;
  side: Side;
  shares: bigint;
  amount: bigint;
  fee: bigint;
  /** SELL: cost basis taken out of the position; BUY: 0. */
  basisPart: bigint;
  /** SELL: `amount − fee − basisPart`; BUY: 0. Stored as `trades.realized_pnl_micros`. */
  realized: bigint;
}

/** Rebuilds a `BookedFill` from a persisted `trades` row (`basisPart = amount − fee − realized` for a SELL). */
export function bookedFillOf(
  positionId: string,
  side: Side,
  shares: bigint,
  amount: bigint,
  fee: bigint,
  realized: bigint | null,
): BookedFill {
  const r = side === "SELL" ? (realized ?? 0n) : 0n;
  return { positionId, side, shares, amount, fee, basisPart: side === "SELL" ? amount - fee - r : 0n, realized: r };
}

export interface FillEffect {
  booked: BookedFill;
  /** Change of the bot's cash: `−(amount + fee)` / `+(amount − fee)`. */
  cashDelta: bigint;
  /** SELL: `booked.realized`; BUY: 0, or the basis written off when it exactly covers a shortfall. */
  realizedDelta: bigint;
  /** The fill brought the position to 0 shares and closed it. */
  closed: boolean;
  /** Closed with lifetime realized PnL > 0. */
  win: boolean;
}

/** Books one fill into an open position and its bot. `ts` is the fill time (epoch ms). */
export function bookFill(acct: BotAccounting, pos: PositionState, fill: BookableFill, ts: number): FillEffect {
  const { side, shares: s, amount, fee } = fill;
  if (pos.status !== "open") throw new AccountingError(`fill on ${pos.status} position ${pos.id}`);
  if (s <= 0n) throw new AccountingError(`non-positive fill size ${s}`);
  if (amount < 0n || fee < 0n) throw new AccountingError(`negative fill amount ${amount} / fee ${fee}`);

  if (side === "BUY") {
    const cost = amount + fee;
    pos.shares += s;
    pos.costBasis += cost;
    acct.cash -= cost;
    acct.feesPaid += fee;
    acct.tradesCount += 1;
    // A BUY can land on 0 shares only by covering a shortfall (see `reverseFill`): the round trip is over.
    const writeOff = pos.shares === 0n ? writeOffBasis(acct, pos) : 0n;
    const closed = pos.shares === 0n;
    if (closed) close(acct, pos, ts);
    return {
      booked: { positionId: pos.id, side, shares: s, amount, fee, basisPart: 0n, realized: 0n },
      cashDelta: -cost,
      realizedDelta: -writeOff,
      closed,
      win: closed && pos.realizedPnl > 0n,
    };
  }

  if (s > pos.shares) throw new AccountingError(`sell of ${s} exceeds ${pos.shares} shares of position ${pos.id}`);
  const basisPart = mulDiv(pos.costBasis, s, pos.shares, "halfEven");
  const net = amount - fee;
  const realized = net - basisPart;
  pos.shares -= s;
  pos.costBasis -= basisPart;
  pos.realizedPnl += realized;
  acct.cash += net;
  acct.realizedPnl += realized;
  acct.feesPaid += fee;
  acct.tradesCount += 1;
  const closed = pos.shares === 0n;
  if (closed) close(acct, pos, ts);
  return {
    booked: { positionId: pos.id, side, shares: s, amount, fee, basisPart, realized },
    cashDelta: net,
    realizedDelta: realized,
    closed,
    win: closed && pos.realizedPnl > 0n,
  };
}

/* ---------------------------------------------------------------- reversal (settlement FAILED) */

export interface ReversalEffect {
  cashDelta: bigint;
  /** Change of realized PnL, including `writeOff`. */
  realizedDelta: bigint;
  /** The position was closed and is open again (its closed-counter contribution was removed). */
  reopened: boolean;
  /** The reversal brought the position to 0 shares with PnL left in it: closed and counted. */
  closed: boolean;
  /** 0 shares, 0 cost, 0 realized: nothing of the position remains; it stays `open` and the caller may drop it. */
  empty: boolean;
  /** Residual cost basis moved into realized when the reversal left 0 shares (`realized −= writeOff`). */
  writeOff: bigint;
  /** Shares went negative: the reversed BUY had already been sold; its SELL is expected to fail as well. */
  shortfall: boolean;
}

/**
 * Compensating entries for a fill whose settlement FAILED: applies the exact negation of the booked
 * deltas, so fill + reversal with nothing in between restores the state bit for bit, and reversals of several
 * fills commute. Fills booked in between keep the basis they were booked with (no re-averaging).
 *
 * - A `closed` position is reopened first (its closed-counter contribution is removed).
 * - Landing on 0 shares: a residual cost basis (possible when fills in between averaged against the reversed one)
 *   is written off into realized; then the position closes and is counted, unless nothing remains
 *   (`empty`: realized 0 — it stays `open`, uncounted).
 * - A BUY whose shares were already sold drives shares negative (`shortfall`); the position stays open until the
 *   SELL's own reversal arrives.
 * - A `resolved` position cannot be reversed (`AccountingError`): the payout is already booked; reconcile by hand.
 */
export function reverseFill(acct: BotAccounting, pos: PositionState, booked: BookedFill, ts: number): ReversalEffect {
  if (booked.positionId !== pos.id) {
    throw new AccountingError(`reversal of a fill of position ${booked.positionId} on ${pos.id}`);
  }
  if (pos.status === "resolved") throw new AccountingError(`reversal on resolved position ${pos.id}`);

  const reopened = pos.status === "closed";
  if (reopened) {
    countClosed(acct, pos.realizedPnl, -1);
    pos.status = "open";
    pos.closedAt = null;
  }

  let cashDelta: bigint;
  let realizedDelta = 0n;
  if (booked.side === "BUY") {
    cashDelta = booked.amount + booked.fee;
    pos.shares -= booked.shares;
    pos.costBasis -= cashDelta;
  } else {
    cashDelta = -(booked.amount - booked.fee);
    realizedDelta = -booked.realized;
    pos.shares += booked.shares;
    pos.costBasis += booked.basisPart;
    pos.realizedPnl += realizedDelta;
  }
  acct.cash += cashDelta;
  acct.feesPaid -= booked.fee;
  acct.tradesCount -= 1;

  acct.realizedPnl += realizedDelta;
  const z = settleZero(acct, pos, ts);
  return {
    cashDelta,
    realizedDelta: realizedDelta - z.writeOff,
    reopened,
    ...z,
    shortfall: pos.shares < 0n,
  };
}

export interface ZeroSettlement {
  closed: boolean;
  empty: boolean;
  writeOff: bigint;
}

/**
 * An open position that a reversal / merge left at 0 shares: the residual cost basis is written off into realized,
 * then it closes (and counts) — or, with nothing left in it (realized 0), stays open and empty for the caller to drop.
 */
function settleZero(acct: BotAccounting, pos: PositionState, ts: number): ZeroSettlement {
  if (pos.shares !== 0n) return { closed: false, empty: false, writeOff: 0n };
  const writeOff = writeOffBasis(acct, pos);
  if (pos.realizedPnl === 0n) return { closed: false, empty: true, writeOff };
  close(acct, pos, ts);
  return { closed: true, empty: false, writeOff };
}

/**
 * Folds `from` into `into` — both open, same bot and token. For a reversal that reopened a closed position while a
 * newer one of the token is open (`unique (bot_id, token_id) where status = 'open'`): shares, cost basis and lifetime
 * realized move over, `from` is left empty (0 / 0 / 0, uncounted) for the caller to drop. Money aggregates of the bot
 * do not change, except a write-off if `into` lands on 0 shares (as in `reverseFill`).
 */
export function mergePosition(
  acct: BotAccounting,
  into: PositionState,
  from: PositionState,
  ts: number,
): ZeroSettlement {
  if (into === from || into.id === from.id) throw new AccountingError(`merge of position ${into.id} into itself`);
  if (into.status !== "open" || from.status !== "open") {
    throw new AccountingError(`merge of ${from.status} position ${from.id} into ${into.status} ${into.id}`);
  }
  if (into.botId !== from.botId || into.tokenId !== from.tokenId) {
    throw new AccountingError(`merge of position ${from.id} into ${into.id} of another bot / token`);
  }
  into.shares += from.shares;
  into.costBasis += from.costBasis;
  into.realizedPnl += from.realizedPnl;
  if (from.openedAt < into.openedAt) into.openedAt = from.openedAt;
  from.shares = 0n;
  from.costBasis = 0n;
  from.realizedPnl = 0n;
  return settleZero(acct, into, ts);
}

/* ---------------------------------------------------------------- resolution & redeem */

/** $1 for the winning outcome, $0 for the others, $0.50 for every outcome of a canceled market. */
export const PAYOUT_WIN = ONE;
export const PAYOUT_LOSE = 0n;
export const PAYOUT_CANCELED = ONE / 2n;

export interface ResolutionEffect {
  /** `floor(shares × payout_per_share)` — integer math of the contract. */
  payout: bigint;
  /** `payout − cost_basis`. */
  realizedDelta: bigint;
  /** Lifetime realized PnL of the position (incl. partial sells) > 0. */
  win: boolean;
}

/**
 * Resolution of an open position: payout = `floor(shares × payoutPerShare)`, `realized += payout −
 * cost_basis`, position → `resolved` / `redeem_status = pending` (shares and cost basis stay on the row for history),
 * bot `pending_redemption += payout`, closed counters as for a closing sale. Cash does not move until `redeemPosition`.
 * An empty position (0 shares, see `ReversalEffect.empty`) is the caller's to drop, not to resolve.
 */
export function resolvePosition(
  acct: BotAccounting,
  pos: PositionState,
  payoutPerShareMicros: bigint,
  ts: number,
): ResolutionEffect {
  if (pos.status !== "open") throw new AccountingError(`resolution of ${pos.status} position ${pos.id}`);
  if (pos.shares <= 0n) throw new AccountingError(`resolution of position ${pos.id} with ${pos.shares} shares`);
  if (payoutPerShareMicros < 0n || payoutPerShareMicros > ONE) {
    throw new AccountingError(`payout per share out of range: ${payoutPerShareMicros}`);
  }
  const payout = notional(pos.shares, payoutPerShareMicros, "floor");
  const realizedDelta = payout - pos.costBasis;
  pos.realizedPnl += realizedDelta;
  pos.status = "resolved";
  pos.payout = payout;
  pos.redeemStatus = "pending";
  pos.closedAt = ts;
  acct.realizedPnl += realizedDelta;
  acct.pendingRedemption += payout;
  countClosed(acct, pos.realizedPnl, 1);
  return { payout, realizedDelta, win: pos.realizedPnl > 0n };
}

/** Redeem confirmed: `cash += payout`, `pending_redemption −= payout`, `redeem_status = redeemed`. PnL unchanged. */
export function redeemPosition(acct: BotAccounting, pos: PositionState): bigint {
  if (pos.status !== "resolved" || pos.payout === null) {
    throw new AccountingError(`redeem of unresolved position ${pos.id}`);
  }
  if (pos.redeemStatus === "redeemed") throw new AccountingError(`position ${pos.id} is already redeemed`);
  acct.cash += pos.payout;
  acct.pendingRedemption -= pos.payout;
  pos.redeemStatus = "redeemed";
  return pos.payout;
}
