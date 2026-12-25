import type { ClobClient } from "../venues/polymarket/clob.js";
import type { L2Signer } from "../venues/polymarket/auth.js";
import { RESTRICTED_COUNTRIES, type GeoblockResult } from "../venues/polymarket/geoblock.js";
import type { Address, Hex, SignedOrder, SubmitResult, VenueOrder } from "../venues/types.js";
import { errorText, usd, type ProbeStatus } from "./result.js";

/**
 * Safety harness shared by every trading probe:
 * - preflight, in this order: geoblock `blocked:false` and not close-only for the API → account not in
 *   close-only mode → pUSD cash ≥ $5 → `GET /data/orders` empty (any order it lists aborts the probe: it may
 *   be a real one; the venue lists the orders of the asking API key only);
 * - risk budget: worst-case spend of the probe ≤ `maxRisk` (≤ $5, configurable lower only); BUY counts its
 *   `makerAmount` (+ a taker-fee allowance unless post-only); a SELL may only sell shares the probe holds and
 *   counts against that inventory, not cash;
 * - every order hash is recorded before submit, so a lost response is still cancelled by id;
 * - `cleanup()` cancels ours by id (never `cancel-all`, never foreign ids), re-lists open orders and throws
 *   `LeftoverOrdersError` when any of ours survive.
 */

/** Hard ceiling of one probe's risk. */
export const MAX_PROBE_RISK_MICROS = 5_000_000n;
/** Cash floor: below it no probe trades. */
export const CASH_FLOOR_MICROS = 5_000_000n;
/**
 * Taker-fee allowance on non-post-only orders: 2 % of the shares, i.e. $0.02 per share. A bound only for
 * markets whose fee per share `rate × (p(1 − p))^exponent` cannot exceed it — see `feeFitsAllowance`.
 */
const FEE_ALLOWANCE_DIVISOR = 50n;
const FEE_ALLOWANCE_PER_SHARE_MICROS = 1_000_000n / FEE_ALLOWANCE_DIVISOR;

/**
 * Upper bound of the taker fee per share (micros) for `feeSchedule {rate, exponent}`, where `fee = shares × rate ×
 * (p(1 − p))^exponent`: p(1 − p) ≤ ¼, so the bound is ⌈rate / 4⌉ for exponent ≥ 1 and `rate` otherwise.
 */
export function maxFeePerShareMicros(rate: bigint, exponent: number): bigint {
  return exponent >= 1 ? (rate + 3n) / 4n : rate;
}

/**
 * Probes only trade where the fixed allowance covers the market's worst-case fee (crypto 0.07 → 0.0175).
 * A negative exponent (unbounded fee near p = 0 or 1) or rate never fits.
 */
export function feeFitsAllowance(rate: bigint, exponent: number): boolean {
  if (exponent < 0 || rate < 0n) return false;
  return maxFeePerShareMicros(rate, exponent) <= FEE_ALLOWANCE_PER_SHARE_MICROS;
}

const feeAllowance = (shares: bigint): bigint => (shares + FEE_ALLOWANCE_DIVISOR - 1n) / FEE_ALLOWANCE_DIVISOR;

/** Worst-case cash of one order: a BUY's `makerAmount` plus a taker-fee allowance unless post-only; a SELL 0. */
export function worstCash(o: {
  side: "BUY" | "SELL";
  makerAmount: bigint;
  takerAmount: bigint;
  postOnly: boolean;
}): bigint {
  if (o.side === "SELL") return 0n;
  return o.makerAmount + (o.postOnly ? 0n : feeAllowance(o.takerAmount));
}

export type AbortReason =
  "geoblock" | "closed_only" | "cash" | "foreign_orders" | "budget" | "no_market" | "precondition";

/** Stops a probe with a recorded status (BLOCKED for venue / wallet conditions). */
export class ProbeAbort extends Error {
  override readonly name = "ProbeAbort";
  constructor(
    readonly status: ProbeStatus,
    readonly reason: AbortReason,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export class RiskRefused extends Error {
  override readonly name = "RiskRefused";
}

export class LeftoverOrdersError extends Error {
  override readonly name = "LeftoverOrdersError";
  constructor(readonly ids: string[]) {
    super(`Probe orders still open after cleanup: ${ids.join(", ")}`);
  }
}

type OrderState = "pending" | "live" | "unknown" | "cancelled" | "done" | "rejected";

export interface TrackedOrder {
  hash: Hex;
  tokenId: string;
  side: "BUY" | "SELL";
  postOnly: boolean;
  /** Worst-case cash (micros) while the outcome is open. */
  worst: bigint;
  /** Shares (micros) a SELL takes from inventory. */
  sellShares: bigint;
  /** Order size in shares (micros) and whether an unfilled remainder rests on the book (GTC / GTD). */
  size: bigint;
  rests: boolean;
  /** Cash actually spent once known (fills). */
  spent: bigint;
  state: OrderState;
  /** The CLOB key that placed it (P2 uses two); cancels and lookups use the same key. */
  auth: L2Signer;
}

export interface Via {
  /** Another CLOB key of the same wallet (P2). */
  auth?: L2Signer;
  /** Another client (P3: h1 / h2 pools). */
  clob?: ClobClient;
}

export interface PreflightReport {
  geoblock: { blocked: boolean; country: string; region: string };
  closedOnly: boolean;
  cash: string;
  openOrders: number;
}

export interface CleanupReport {
  cancelled: string[];
  notCanceled: Record<string, string>;
  foreign: string[];
  leftovers: string[];
  errors: string[];
}

export interface GuardOptions {
  clob: ClobClient;
  auth: L2Signer;
  wallet: Address;
  geoblock: () => Promise<GeoblockResult>;
  maxRiskMicros?: bigint;
  log?: (line: string) => void;
}

export class ProbeGuard {
  readonly maxRisk: bigint;
  readonly tracked = new Map<string, TrackedOrder>();
  private readonly inventory_ = new Map<string, bigint>();
  private readonly o: GuardOptions;
  private preflightDone = false;
  private cleanupPromise: Promise<CleanupReport> | null = null;

  constructor(o: GuardOptions) {
    const max = o.maxRiskMicros ?? MAX_PROBE_RISK_MICROS;
    if (max <= 0n || max > MAX_PROBE_RISK_MICROS)
      throw new RiskRefused(`Risk limit must be in (0, $5], got $${usd(max)}`);
    this.o = o;
    this.maxRisk = max;
  }

  private log(line: string): void {
    this.o.log?.(line);
  }

  async preflight(): Promise<PreflightReport> {
    const geo = await this.o.geoblock();
    const geoblock = { blocked: geo.blocked, country: geo.country, region: geo.region };
    if (geo.blocked)
      throw new ProbeAbort("BLOCKED", "geoblock", `Server location is geoblocked (${geo.country || "unknown"})`, {
        geoblock,
      });
    if (RESTRICTED_COUNTRIES.has(geo.country.toUpperCase())) {
      throw new ProbeAbort("BLOCKED", "geoblock", `Server location is close-only for the API (${geo.country})`, {
        geoblock,
      });
    }
    const closedOnly = await this.o.clob.closedOnly(this.o.auth);
    if (closedOnly)
      throw new ProbeAbort("BLOCKED", "closed_only", "Account is in close-only mode", { geoblock, closedOnly });
    const cash = (await this.o.clob.balanceAllowance(this.o.auth, "COLLATERAL")).balance;
    if (cash < CASH_FLOOR_MICROS) {
      throw new ProbeAbort("BLOCKED", "cash", `Wallet cash $${usd(cash)} is below the $5 floor`, {
        geoblock,
        closedOnly,
        cash: usd(cash),
      });
    }
    const open = await this.o.clob.openOrders(this.o.auth);
    if (open.length > 0) {
      throw new ProbeAbort(
        "BLOCKED",
        "foreign_orders",
        `Wallet has ${open.length} open order(s) not created by this probe; aborting without placing anything`,
        {
          geoblock,
          closedOnly,
          cash: usd(cash),
          openOrders: open.length,
        },
      );
    }
    this.preflightDone = true;
    return { geoblock, closedOnly, cash: usd(cash)!, openOrders: 0 };
  }

  /** Shares the probe holds (bought by this or an earlier probe of the run) and may sell. */
  addInventory(tokenId: string, shares: bigint): void {
    this.inventory_.set(tokenId, (this.inventory_.get(tokenId) ?? 0n) + shares);
  }

  held(tokenId: string): bigint {
    return this.inventory_.get(tokenId) ?? 0n;
  }

  /** Cash committed: open outcomes at their worst case, settled ones at what they spent. */
  committed(): bigint {
    let sum = 0n;
    for (const t of this.tracked.values()) {
      if (t.state === "pending" || t.state === "live" || t.state === "unknown") sum += t.worst;
      else if (t.state === "cancelled")
        sum += t.worst; // until reconciled: a partial fill may hide behind a cancel
      else if (t.state === "done") sum += t.spent;
    }
    return sum;
  }

  private sharesCommitted(tokenId: string): bigint {
    let sum = 0n;
    // A settled (done) SELL has already left the inventory; counting it here too would subtract it twice.
    for (const t of this.tracked.values())
      if (t.tokenId === tokenId && t.side === "SELL" && t.state !== "rejected" && t.state !== "done")
        sum += t.sellShares;
    return sum;
  }

  private worstOf(o: SignedOrder): bigint {
    return worstCash({
      side: o.order.side,
      makerAmount: o.makerAmount,
      takerAmount: o.takerAmount,
      postOnly: o.postOnly,
    });
  }

  /** Throws `RiskRefused` if the orders do not fit the budget / inventory. Nothing is recorded. */
  check(orders: readonly SignedOrder[]): void {
    if (!this.preflightDone) throw new RiskRefused("preflight() must pass before any order");
    if (this.cleanupPromise) throw new RiskRefused("Cleanup has started (run finished or interrupted): no new orders");
    let add = 0n;
    const sells = new Map<string, bigint>();
    for (const o of orders) {
      add += this.worstOf(o);
      if (o.order.side === "SELL") sells.set(o.order.tokenId, (sells.get(o.order.tokenId) ?? 0n) + o.makerAmount);
    }
    const total = this.committed() + add;
    if (total > this.maxRisk) throw new RiskRefused(`Risk budget exceeded: $${usd(total)} > $${usd(this.maxRisk)}`);
    for (const [token, shares] of sells) {
      const free = this.held(token) - this.sharesCommitted(token);
      if (shares > free)
        throw new RiskRefused(
          `SELL of ${usd(shares)} shares exceeds the ${usd(free < 0n ? 0n : free)} held by the probe`,
        );
    }
  }

  /**
   * Budget check → record every hash → submit. A network error leaves the orders `unknown` (they may exist):
   * cleanup cancels them by hash. Returns the per-order results, or throws the transport error.
   */
  async submit(orders: readonly SignedOrder[], via: Via = {}): Promise<SubmitResult[]> {
    this.check(orders);
    const auth = via.auth ?? this.o.auth;
    const clob = via.clob ?? this.o.clob;
    for (const o of orders) {
      this.tracked.set(o.orderHash.toLowerCase(), {
        hash: o.orderHash,
        tokenId: o.order.tokenId,
        side: o.order.side,
        postOnly: o.postOnly,
        worst: this.worstOf(o),
        sellShares: o.order.side === "SELL" ? o.makerAmount : 0n,
        size: o.order.side === "SELL" ? o.makerAmount : o.takerAmount,
        rests: o.orderType === "GTC" || o.orderType === "GTD",
        spent: 0n,
        state: "pending",
        auth,
      });
    }
    let results: SubmitResult[];
    try {
      results = await clob.postOrders(auth, orders);
    } catch (err) {
      for (const o of orders) this.tracked.get(o.orderHash.toLowerCase())!.state = "unknown";
      throw err;
    }
    results.forEach((r, i) => {
      const t = this.tracked.get(orders[i]!.orderHash.toLowerCase())!;
      if (!r.ok) {
        t.state = r.error?.kind === "network" ? "unknown" : "rejected";
        return;
      }
      if (r.status === "matched") {
        const filled = t.side === "BUY" ? r.takingAmount : r.makingAmount;
        if (t.rests && (filled === null || filled < t.size)) {
          // Partly filled with the remainder resting (or no fill amount to tell): open at its worst case until
          // `reconcile` settles it from the venue.
          t.state = "live";
          return;
        }
        t.state = "done";
        if (t.side === "BUY") {
          // Without a reported fill amount (missing, or an empty string parsed as 0) the whole worst case stays spent.
          const reported =
            r.makingAmount !== null && r.makingAmount > 0n && r.takingAmount !== null && r.takingAmount > 0n;
          t.spent = reported ? r.makingAmount! + (t.postOnly ? 0n : feeAllowance(r.takingAmount!)) : t.worst;
          if (r.takingAmount) this.addInventory(t.tokenId, r.takingAmount);
        } else this.addInventory(t.tokenId, -(r.makingAmount || t.sellShares));
        return;
      }
      t.state = "live";
    });
    return results;
  }

  /** Cancels probe orders by id (foreign ids are refused). */
  async cancel(
    ids: readonly string[],
    via: Via = {},
  ): Promise<{ canceled: string[]; notCanceled: Record<string, string> }> {
    for (const id of ids)
      if (!this.tracked.has(id.toLowerCase()))
        throw new RiskRefused(`Refusing to cancel ${id}: not placed by this probe`);
    const byAuth = new Map<L2Signer, string[]>();
    for (const id of ids) {
      const t = this.tracked.get(id.toLowerCase())!;
      const g = byAuth.get(t.auth) ?? [];
      g.push(t.hash);
      byAuth.set(t.auth, g);
    }
    const clob = via.clob ?? this.o.clob;
    const out = { canceled: [] as string[], notCanceled: {} as Record<string, string> };
    for (const [auth, g] of byAuth) {
      const r = await clob.cancelOrders(auth, g);
      out.canceled.push(...r.canceled);
      Object.assign(out.notCanceled, r.notCanceled);
    }
    for (const id of out.canceled) {
      const t = this.tracked.get(id.toLowerCase());
      if (t && t.state !== "done") t.state = "cancelled";
    }
    return out;
  }

  /**
   * Settles cancelled / unknown / live orders from `GET /data/order` (a live one may have filled, or been
   * cancelled by the venue): unfilled ones stop counting, filled parts count
   * as spent (rounded up, plus the fee allowance) and move inventory. An order the venue does not return is
   * not settled: an `unknown` one may still appear (the venue commits asynchronously) and keeps its worst case and its place
   * in cleanup; a `cancelled` one counts at its worst case.
   */
  async reconcile(): Promise<void> {
    for (const t of this.tracked.values()) {
      if (t.state !== "cancelled" && t.state !== "unknown" && t.state !== "live") continue;
      const o = await this.o.clob.order(t.auth, t.hash);
      if (o === null) {
        if (t.state === "cancelled") {
          // Nothing to settle from: assume it filled in full (worst cash for a BUY, all shares sold for a SELL).
          t.state = "done";
          t.spent = t.worst;
          if (t.side === "SELL") this.addInventory(t.tokenId, -t.sellShares);
        }
        continue;
      }
      // A status the parser does not know settles nothing: the order keeps its state and worst case.
      if (o.status === "unknown") continue;
      if (o.status === "live" || o.status === "delayed" || o.status === "unmatched") {
        t.state = "live";
        continue;
      }
      t.state = "done";
      const filledCash = (o.sizeMatched * o.price + 999_999n) / 1_000_000n;
      t.spent = t.side === "BUY" ? filledCash + (t.postOnly ? 0n : feeAllowance(o.sizeMatched)) : 0n;
      if (o.sizeMatched > 0n) this.addInventory(t.tokenId, t.side === "BUY" ? o.sizeMatched : -o.sizeMatched);
    }
  }

  /** Open orders as seen by every CLOB key the probe used (the listing may be per key), deduplicated. */
  private async listOpen(): Promise<VenueOrder[]> {
    const auths = new Set<L2Signer>([this.o.auth, ...[...this.tracked.values()].map((t) => t.auth)]);
    const seen = new Map<string, VenueOrder>();
    for (const a of auths) for (const o of await this.o.clob.openOrders(a)) seen.set(o.id.toLowerCase(), o);
    return [...seen.values()];
  }

  /** Aborts when `auth` (e.g. P2's second key) sees any open order the probe did not place. */
  async assertNoForeignOrders(auth: L2Signer): Promise<void> {
    const foreign = (await this.o.clob.openOrders(auth)).filter((o) => !this.tracked.has(o.id.toLowerCase()));
    if (foreign.length > 0) {
      throw new ProbeAbort(
        "BLOCKED",
        "foreign_orders",
        `Wallet has ${foreign.length} open order(s) not created by this probe; aborting`,
        { openOrders: foreign.length },
      );
    }
  }

  /** Shares held per token (for the next probe of the run). */
  inventory(): Map<string, bigint> {
    return new Map([...this.inventory_].filter(([, v]) => v > 0n));
  }

  /**
   * After cleanup and the final `reconcile`: an order that only turned out live now (an async commit that
   * landed after cleanup listed the open orders) is cancelled by id. Returns those ids; the run
   * treats them as leftovers.
   */
  async cancelLate(): Promise<string[]> {
    const late = [...this.tracked.values()].filter((t) => t.state === "live").map((t) => t.hash);
    if (late.length) {
      this.log(`ERROR: probe order(s) went live after cleanup: ${late.join(", ")}; cancelling by id`);
      const r = await this.cancel(late);
      const failed = Object.entries(r.notCanceled);
      if (failed.length) this.log(`ERROR: not cancelled: ${failed.map(([id, why]) => `${id} (${why})`).join(", ")}`);
    }
    return late;
  }

  /** Idempotent: concurrent callers (finally + signal) share one run. */
  cleanup(): Promise<CleanupReport> {
    this.cleanupPromise ??= this.doCleanup();
    return this.cleanupPromise;
  }

  private async doCleanup(): Promise<CleanupReport> {
    const report: CleanupReport = { cancelled: [], notCanceled: {}, foreign: [], leftovers: [], errors: [] };
    const openIds = () =>
      [...this.tracked.values()]
        .filter((t) => t.state === "pending" || t.state === "live" || t.state === "unknown")
        .map((t) => t.hash);
    const cancelOurs = async (ids: string[]) => {
      if (ids.length === 0) return;
      try {
        const r = await this.cancel(ids);
        report.cancelled.push(...r.canceled);
        Object.assign(report.notCanceled, r.notCanceled);
      } catch (err) {
        report.errors.push(`cancel: ${errorText(err)}`);
      }
    };
    await cancelOurs(openIds());
    let ours: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      let open: VenueOrder[];
      try {
        open = await this.listOpen();
      } catch (err) {
        report.errors.push(`list: ${errorText(err)}`);
        ours = openIds();
        continue;
      }
      ours = open.filter((o) => this.tracked.has(o.id.toLowerCase())).map((o) => o.id);
      report.foreign = open.filter((o) => !this.tracked.has(o.id.toLowerCase())).map((o) => o.id);
      if (ours.length === 0) break;
      if (attempt === 0) await cancelOurs(ours);
    }
    report.leftovers = ours;
    if (report.foreign.length) this.log(`WARN: ${report.foreign.length} foreign open order(s) left untouched`);
    if (ours.length) {
      this.log(`ERROR: probe orders still open after cleanup: ${ours.join(", ")}`);
      throw Object.assign(new LeftoverOrdersError(ours), { report });
    }
    return report;
  }
}
