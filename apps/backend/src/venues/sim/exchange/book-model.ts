import { ONE } from "@astra/shared";
import type { Address, OrderBookSnapshot, Side } from "../../types.js";

/**
 * Book state of the fill model: the core's own copy of the external book `R`, the per-wallet claims `C`
 * on its levels and the `LevelTape` that pairs level shrinks with trade prints.
 *
 * - `R` is kept by the core (the market-data book is updated before the core hears of a change, so the level
 *   size before the change would be lost).
 * - Claim `C(w, token, side, price)`: external size wallet `w` took and that may still be displayed; available
 *   `A = max(0, R − C)`. Rules apply on level updates only: growth keeps `C`, a shrink to `R′` → `C = min(C, R′)`,
 *   a removed level → 0. A write is never clamped to `R` (the mirror level may get a claim before its own growth).
 * - `LevelTape` (every level, both sides): shrinks and prints at a level pair FIFO by volume within `W` (either
 *   comes first). Paired = a trade; an unpaired shrink older than `W` = a cancel (the core cuts the queue ahead pro
 *   rata); an unpaired print older than `W` is dropped. Unpaired shrinks stay `W_pool` for the pre-trade depth of
 *   the print pool.
 */

const TAPE_WINDOW_MS = 1_000;
const TAPE_POOL_WINDOW_MS = 5_000;

export const opposite = (s: Side): Side => (s === "BUY" ? "SELL" : "BUY");
export const levelKey = (token: string, side: Side, price: bigint): string => `${token}|${side}|${price}`;
/** The same displayed order on the complement's book: `(t̄, s̄, 1 − p)`. */
export const mirrorOf = (comp: string, side: Side, price: bigint): [string, Side, bigint] => [
  comp,
  opposite(side),
  ONE - price,
];

type Levels = { BUY: Map<bigint, bigint>; SELL: Map<bigint, bigint> };

export class BookMirror {
  private readonly books = new Map<string, Levels>();

  seeded(token: string): boolean {
    return this.books.has(token);
  }

  /** Replaces the token's levels (first snapshot or a restore); no tape, no claim rules. */
  seed(s: OrderBookSnapshot): void {
    const l: Levels = { BUY: new Map(), SELL: new Map() };
    for (const b of s.bids) if (b.size > 0n) l.BUY.set(b.price, b.size);
    for (const a of s.asks) if (a.size > 0n) l.SELL.set(a.price, a.size);
    this.books.set(s.assetId, l);
  }

  /** Forgets the token's levels (unsubscribed); the next snapshot seeds it again. */
  drop(token: string): void {
    this.books.delete(token);
  }

  size(token: string, side: Side, price: bigint): bigint {
    return this.books.get(token)?.[side].get(price) ?? 0n;
  }

  /** Sets a level; returns the size before. */
  set(token: string, side: Side, price: bigint, size: bigint): bigint {
    const l = this.books.get(token);
    if (!l) return 0n;
    const old = l[side].get(price) ?? 0n;
    if (size > 0n) l[side].set(price, size);
    else l[side].delete(price);
    return old;
  }

  /** Prices of one side (unsorted). */
  prices(token: string, side: Side): bigint[] {
    return [...(this.books.get(token)?.[side].keys() ?? [])];
  }

  /** Prices of `side` a resting order of the other side at `limit` crosses, best for it first (usually none). */
  crossing(token: string, side: Side, limit: bigint): bigint[] {
    const out: bigint[] = [];
    const levels = this.books.get(token)?.[side];
    if (!levels) return out;
    // Asks (SELL) at or below a BUY's limit, cheapest first; bids at or above a SELL's limit, highest first.
    for (const p of levels.keys()) if (side === "SELL" ? p <= limit : p >= limit) out.push(p);
    if (out.length > 1) out.sort(side === "SELL" ? (a, b) => (a < b ? -1 : 1) : (a, b) => (a > b ? -1 : 1));
    return out;
  }
}

export interface ClaimEntry {
  wallet: Address;
  tokenId: string;
  bookSide: Side;
  price: bigint;
  claimed: bigint;
}

export class Claims {
  private readonly levels = new Map<
    string,
    { tokenId: string; bookSide: Side; price: bigint; by: Map<string, { wallet: Address; claimed: bigint }> }
  >();

  constructor(private readonly onChange: (e: ClaimEntry) => void) {}

  get(wallet: Address, token: string, side: Side, price: bigint): bigint {
    return this.levels.get(levelKey(token, side, price))?.by.get(wallet.toLowerCase())?.claimed ?? 0n;
  }

  add(wallet: Address, token: string, side: Side, price: bigint, shares: bigint): void {
    this.set(wallet, token, side, price, this.get(wallet, token, side, price) + shares);
  }

  set(wallet: Address, token: string, side: Side, price: bigint, claimed: bigint): void {
    const k = levelKey(token, side, price);
    let l = this.levels.get(k);
    if (!l) {
      if (claimed <= 0n) return;
      this.levels.set(k, (l = { tokenId: token, bookSide: side, price, by: new Map() }));
    }
    if (claimed > 0n) l.by.set(wallet.toLowerCase(), { wallet, claimed });
    else l.by.delete(wallet.toLowerCase());
    if (l.by.size === 0) this.levels.delete(k);
    this.onChange({ wallet, tokenId: token, bookSide: side, price, claimed: claimed > 0n ? claimed : 0n });
  }

  /** Level update rule: `C = min(C, R′)` for every wallet (0 when the level is gone). */
  clamp(token: string, side: Side, price: bigint, size: bigint): void {
    const l = this.levels.get(levelKey(token, side, price));
    if (!l) return;
    for (const c of [...l.by.values()]) if (c.claimed > size) this.set(c.wallet, token, side, price, size);
  }

  /** Every claim on the token's levels. */
  ofToken(token: string): ClaimEntry[] {
    const out: ClaimEntry[] = [];
    for (const l of this.levels.values()) {
      if (l.tokenId !== token) continue;
      for (const c of l.by.values())
        out.push({ wallet: c.wallet, tokenId: l.tokenId, bookSide: l.bookSide, price: l.price, claimed: c.claimed });
    }
    return out;
  }

  all(): ClaimEntry[] {
    const out: ClaimEntry[] = [];
    for (const l of this.levels.values())
      for (const c of l.by.values())
        out.push({ wallet: c.wallet, tokenId: l.tokenId, bookSide: l.bookSide, price: l.price, claimed: c.claimed });
    return out;
  }
}

/** An unpaired level shrink. `stamp` orders it against orders joining the level (`SimOrder.stamp`). */
export interface TapeShrink {
  at: number;
  stamp: number;
  left: bigint;
  rBefore: bigint;
  /** Already applied as a cancel (older than `W`); still counts as pre-trade depth until `W_pool`. */
  cancelled: boolean;
}

/** Part of a print paired with an earlier shrink. */
export interface PairedPortion {
  stamp: number;
  amount: bigint;
  cancelled: boolean;
}

interface Tape {
  key: string;
  token: string;
  side: Side;
  price: bigint;
  shrinks: TapeShrink[];
  prints: { at: number; left: bigint }[];
}

/** Period of `LevelTape.advance`'s sweep of the expired tapes. */
const SWEEP_MS = 250;

export class LevelTape {
  private readonly tapes = new Map<string, Tape>();
  /** Shrinks in arrival order, for the cancel at `W`. */
  private due: { key: string; s: TapeShrink }[] = [];
  private swept = -Infinity;

  constructor(
    private readonly now: () => number,
    /** A shrink unpaired this long is a cancel: `(key, shrink)`. */
    private readonly onCancel: (key: string, s: TapeShrink) => void,
    readonly windowMs = TAPE_WINDOW_MS,
    readonly poolWindowMs = TAPE_POOL_WINDOW_MS,
  ) {}

  private tape(key: string): Tape {
    let t = this.tapes.get(key);
    if (!t) {
      const [token, side, price] = key.split("|") as [string, Side, string];
      this.tapes.set(key, (t = { key, token, side, price: BigInt(price), shrinks: [], prints: [] }));
    }
    return t;
  }

  private prune(t: Tape, now: number): void {
    t.shrinks = t.shrinks.filter((s) => s.left > 0n && s.at >= now - this.poolWindowMs);
    t.prints = t.prints.filter((p) => p.left > 0n && p.at >= now - this.windowMs);
    if (t.shrinks.length === 0 && t.prints.length === 0) this.tapes.delete(t.key);
  }

  /** Applies cancels of shrinks older than `W` and drops what left both windows. */
  advance(): void {
    const now = this.now();
    let i = 0;
    for (; i < this.due.length; i++) {
      const { key, s } = this.due[i]!;
      if (s.at >= now - this.windowMs) break;
      if (s.left > 0n && !s.cancelled) {
        s.cancelled = true;
        this.onCancel(key, s);
      }
    }
    if (i > 0) this.due = this.due.slice(i);
    // Memory only: every read prunes its tape or filters by the windows itself, so the sweep of every tape runs
    // at most every `SWEEP_MS`, not on every book event (a paper worker sees ~1000 / s over thousands of tapes).
    if (now - this.swept < SWEEP_MS) return;
    this.swept = now;
    for (const t of this.tapes.values()) this.prune(t, now);
  }

  /** A level shrink: pairs with earlier unpaired prints first, the rest waits for a print. */
  shrink(key: string, amount: bigint, rBefore: bigint, stamp: number): void {
    const now = this.now();
    const t = this.tape(key);
    this.prune(t, now);
    let left = amount;
    for (const p of t.prints) {
      if (left <= 0n) break;
      const take = p.left < left ? p.left : left;
      p.left -= take;
      left -= take;
    }
    if (left > 0n) {
      const s: TapeShrink = { at: now, stamp, left, rBefore, cancelled: false };
      this.tape(key).shrinks.push(s);
      this.due.push({ key, s });
    } else this.prune(t, now);
  }

  /** Unpaired shrink volume of the level within `W_pool` (optionally only shrinks before `stamp`). */
  pending(key: string, beforeStamp = Infinity): bigint {
    const t = this.tapes.get(key);
    if (!t) return 0n;
    const since = this.now() - this.poolWindowMs;
    let v = 0n;
    for (const s of t.shrinks) if (s.at >= since && s.stamp < beforeStamp) v += s.left;
    return v;
  }

  /** Print volume traded at the level: pairs with pending shrinks FIFO, the rest waits `W` for a shrink. */
  print(key: string, amount: bigint): PairedPortion[] {
    const now = this.now();
    const t = this.tape(key);
    this.prune(t, now);
    const out: PairedPortion[] = [];
    let left = amount;
    for (const s of t.shrinks) {
      if (left <= 0n) break;
      const take = s.left < left ? s.left : left;
      if (take <= 0n) continue;
      s.left -= take;
      left -= take;
      out.push({ stamp: s.stamp, amount: take, cancelled: s.cancelled });
    }
    if (left > 0n) this.tape(key).prints.push({ at: now, left });
    else this.prune(t, now);
    return out;
  }

  /** Prices of the token's side with unpaired shrinks within `W_pool` (levels that may be gone from `R`). */
  pendingPrices(token: string, side: Side): bigint[] {
    const since = this.now() - this.poolWindowMs;
    const out: bigint[] = [];
    for (const t of this.tapes.values())
      if (t.token === token && t.side === side && t.shrinks.some((s) => s.left > 0n && s.at >= since))
        out.push(t.price);
    return out;
  }
}
