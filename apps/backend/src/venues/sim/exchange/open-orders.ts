import type { Side } from "../../types.js";
import { levelKey } from "./book-model.js";

interface Keyed {
  readonly tokenId: string;
  readonly side: Side;
  readonly price: bigint;
}

/**
 * The open (LIVE and DELAYED) orders of the core, also indexed by level and by token: a level update, a tape cancel
 * or a crossing pass reads the orders it concerns instead of every open order (with many paper bots the
 * paper worker ran a full scan per level change). Iteration is in insertion order, as a `Set`. An order's token,
 * side and price never change while it is open.
 */
export class OpenOrders<T extends Keyed> implements Iterable<T> {
  private readonly all = new Set<T>();
  private readonly levels = new Map<string, Set<T>>();
  private readonly tokens = new Map<string, Set<T>>();

  get size(): number {
    return this.all.size;
  }

  has(o: T): boolean {
    return this.all.has(o);
  }

  add(o: T): void {
    if (this.all.has(o)) return;
    this.all.add(o);
    put(this.levels, levelKey(o.tokenId, o.side, o.price), o);
    put(this.tokens, o.tokenId, o);
  }

  delete(o: T): boolean {
    if (!this.all.delete(o)) return false;
    drop(this.levels, levelKey(o.tokenId, o.side, o.price), o);
    drop(this.tokens, o.tokenId, o);
    return true;
  }

  /** The open orders at a level (`levelKey`). */
  atLevel(key: string): Iterable<T> {
    return this.levels.get(key) ?? NONE;
  }

  /** The open orders of a token. */
  ofToken(token: string): Iterable<T> {
    return this.tokens.get(token) ?? NONE;
  }

  [Symbol.iterator](): Iterator<T> {
    return this.all[Symbol.iterator]();
  }
}

const NONE: readonly never[] = [];

function put<T>(m: Map<string, Set<T>>, k: string, o: T): void {
  const s = m.get(k);
  if (s) s.add(o);
  else m.set(k, new Set([o]));
}

function drop<T>(m: Map<string, Set<T>>, k: string, o: T): void {
  const s = m.get(k);
  if (!s) return;
  s.delete(o);
  if (!s.size) m.delete(k);
}
