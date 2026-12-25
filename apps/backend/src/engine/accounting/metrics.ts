/**
 * Live metrics of a bot:
 * - `positions_value = Σ floor(shares × mark)` over OPEN positions, floored per position (as `api/read/mappers.ts`:
 *   the value of a position is what it could at most be sold for, never rounded up); a token without a mark is
 *   valued at cost (unrealized 0) rather than at an invented price;
 * - `unrealized = positions_value − Σ cost_basis(open)`;
 * - `equity = cash + positions_value + pending_redemption`; `total_pnl = equity − capital`;
 * - `roi = total_pnl / peak_capital` (ratio micros, half-even).
 *
 * `total_pnl − (realized + unrealized) = cash + Σ cost_basis(open) + pending_redemption − capital − realized`: the
 * mark and its rounding cancel out, so the invariant holds exactly for any mark as long as the booking keeps that
 * conservation law (it does, `book.ts`). `checkInvariant` verifies it in bigint, no epsilon.
 */
import { notional, ratio } from "@astra/shared";
import type { BotAccounting, BotLiveMetrics, PositionState } from "../model.js";

/** Mark price (micros) of a token, or `null` when unknown. */
export type MarkFn = (tokenId: string) => bigint | null;

export function computeLiveMetrics(
  acct: BotAccounting,
  positions: Iterable<PositionState>,
  mark: MarkFn,
): BotLiveMetrics {
  let positionsValue = 0n;
  let openCostBasis = 0n;
  for (const pos of positions) {
    if (pos.status !== "open") continue;
    const m = mark(pos.tokenId);
    positionsValue += m === null ? pos.costBasis : notional(pos.shares, m, "floor");
    openCostBasis += pos.costBasis;
  }
  const equity = acct.cash + positionsValue + acct.pendingRedemption;
  const totalPnl = equity - acct.capital;
  return {
    positionsValue,
    openCostBasis,
    unrealizedPnl: positionsValue - openCostBasis,
    equity,
    totalPnl,
    roi: ratio(totalPnl, acct.peakCapital),
  };
}

export interface InvariantViolation {
  totalPnl: bigint;
  realizedPnl: bigint;
  unrealizedPnl: bigint;
  /** `totalPnl − (realized + unrealized)`, ≠ 0. */
  diff: bigint;
  cash: bigint;
  openCostBasis: bigint;
  pendingRedemption: bigint;
  capital: bigint;
}

/**
 * `total_pnl == realized + unrealized`, exactly. `null` when it holds; otherwise the numbers for the
 * ERROR log `SYSTEM` and `astra_invariant_violations_total`.
 */
export function checkInvariant(acct: BotAccounting, m: BotLiveMetrics): InvariantViolation | null {
  const diff = m.totalPnl - (acct.realizedPnl + m.unrealizedPnl);
  if (diff === 0n) return null;
  return {
    totalPnl: m.totalPnl,
    realizedPnl: acct.realizedPnl,
    unrealizedPnl: m.unrealizedPnl,
    diff,
    cash: acct.cash,
    openCostBasis: m.openCostBasis,
    pendingRedemption: acct.pendingRedemption,
    capital: acct.capital,
  };
}

/* ---------------------------------------------------------------- drawdown */

export interface DrawdownPoint {
  /** `pnl_t = equity_t − capital_t`. */
  pnl: bigint;
  /** `pnl_peak − pnl_t` after the update (≥ 0). */
  drawdown: bigint;
  /** `max_dd_usd` / `max_dd_ratio` changed. */
  maxChanged: boolean;
}

/**
 * Incremental max drawdown on each equity point: the largest fall of `pnl_t` from its running peak, in USD
 * and as a ratio of `peak_capital_t` at the trough of that largest fall (half-even; 0 when the peak capital is 0).
 * `pnlPeak` starts at 0 (`pnl` of a new bot). A withdraw moves equity and capital together, so it is no drawdown.
 */
export function updateDrawdown(acct: BotAccounting, equity: bigint): DrawdownPoint {
  const pnl = equity - acct.capital;
  if (pnl > acct.pnlPeak) acct.pnlPeak = pnl;
  const drawdown = acct.pnlPeak - pnl;
  const maxChanged = drawdown > acct.maxDdUsd;
  if (maxChanged) {
    acct.maxDdUsd = drawdown;
    acct.maxDdRatio = ratio(drawdown, acct.peakCapital);
  }
  return { pnl, drawdown, maxChanged };
}
