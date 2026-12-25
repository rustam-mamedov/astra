import { ONE, parseDec } from "@astra/shared";
import { getAddress } from "viem";
import type { Address, Hex, OrderType, Side, VenueMarket } from "../../types.js";
import { SimWallets, type SimApiKey, type SimChange, type SimObserver } from "../wallets.js";
import { SimExchangeCore, type SimCoreOptions, type SimFill, type SubmitBody } from "./core.js";
import { ManualMarketData, type MarketDataFactory } from "./market-data.js";

/**
 * Test kit of the fill model: a `SimExchangeCore` on a fake clock with `ManualMarketData`, orders placed
 * as raw `POST /order` items (signatures not verified). Tests only.
 */

export const COND = `0x${"cd".repeat(32)}` as Hex;
export const UP = "71321045679252212594626385532706912750332728571942532289631379312455583992563";
export const DOWN = "52114319501245915516055106046884209969926127482827954674443846427813813222426";
export const d = (s: string) => parseDec(s);
export const lv = (price: string, size: string) => ({ price: d(price), size: d(size) });
export const T0 = 1_790_000_000_000;

export function market(o: Partial<VenueMarket> = {}): VenueMarket {
  return {
    conditionId: COND,
    question: "Bitcoin Up or Down?",
    slug: "btc-updown-15m-1",
    eventSlug: "btc-updown-15m-1",
    seriesSlug: "btc-up-or-down-15m",
    tokens: [
      { tokenId: UP, outcome: "Up" },
      { tokenId: DOWN, outcome: "Down" },
    ],
    negRisk: false,
    tickSize: "0.01",
    minOrderSize: 5n * ONE,
    acceptingOrders: true,
    closed: false,
    startDate: null,
    endDate: null,
    feesEnabled: false,
    feeSchedule: { rate: 70_000n, exponent: 1, takerOnly: true, rebateRate: 0n },
    secondsDelay: 0,
    ...o,
  };
}

export interface KitOptions extends Partial<Omit<SimCoreOptions, "wallets" | "marketData" | "events">> {
  cash?: bigint;
  marketData?: MarketDataFactory;
  observer?: SimObserver;
}

export class Kit {
  clock = T0;
  readonly md = new ManualMarketData(() => this.clock);
  readonly wallets: SimWallets;
  readonly core: SimExchangeCore;
  readonly fills: SimFill[] = [];
  readonly events: { owner: string; msg: Record<string, unknown> }[] = [];
  /** Order salts are unique across kits (a restored core must not see a new order as a duplicate). */
  private static salt = 1;
  private keys = 0;

  constructor(o: KitOptions = {}) {
    this.wallets = new SimWallets(o.cash ?? 1000n * ONE);
    if (o.observer) this.wallets.observer = o.observer;
    this.core = new SimExchangeCore({
      markets: [market()],
      takerDelay: null,
      verifySignatures: false,
      mineMs: 0,
      confirmMs: 1_000_000,
      bookWaitMs: 20,
      ...o,
      now: o.now ?? (() => this.clock),
      wallets: this.wallets,
      marketData: o.marketData ?? this.md.factory,
      onFill: (f) => {
        this.fills.push(f);
        o.onFill?.(f);
      },
      events: { onUserEvent: (owner, _m, msg) => this.events.push({ owner, msg }) },
    });
  }

  /** A registered API key with its own wallet. */
  key(name = `k${this.keys}`): SimApiKey {
    const n = ++this.keys;
    const wallet = getAddress(`0x${n.toString(16).padStart(40, "a")}`) as Address;
    this.wallets.registerKey({ apiKey: name, secret: "c2VjcmV0", passphrase: "p" }, wallet, wallet);
    this.wallets.wallet(wallet);
    return this.wallets.byApiKey(name)!;
  }

  /** A raw `POST /order` item. */
  item(
    k: SimApiKey,
    tokenId: string,
    side: Side,
    makerAmount: bigint,
    takerAmount: bigint,
    orderType: OrderType,
    extra: { postOnly?: boolean; expiration?: number } = {},
  ) {
    return {
      owner: k.apiKey,
      orderType,
      postOnly: extra.postOnly ?? false,
      order: {
        salt: Kit.salt++,
        maker: k.wallet,
        signer: k.wallet,
        tokenId,
        makerAmount: String(makerAmount),
        takerAmount: String(takerAmount),
        side,
        expiration: String(extra.expiration ?? 0),
        timestamp: String(this.clock),
        signature: "0x",
        signatureType: 3,
        metadata: `0x${"00".repeat(32)}`,
        builder: `0x${"00".repeat(32)}`,
      },
    };
  }

  /** A limit order of `size` shares at `price` (GTC by default). */
  limit(
    k: SimApiKey,
    tokenId: string,
    side: Side,
    price: string,
    size: string,
    o: { type?: OrderType; postOnly?: boolean; expiration?: number } = {},
  ): Promise<SubmitBody> {
    const shares = d(size);
    const usd = (shares * d(price)) / ONE;
    const [maker, taker] = side === "BUY" ? [usd, shares] : [shares, usd];
    return this.core.place(k, this.item(k, tokenId, side, maker, taker, o.type ?? "GTC", o));
  }

  /** A market BUY spending `usd` with the worst price `price` (SDK: shares floored to 5 dp). */
  buy(k: SimApiKey, tokenId: string, usd: string, price: string, type: "FOK" | "FAK" = "FAK"): Promise<SubmitBody> {
    const amount = d(usd);
    const shares = ((amount * ONE) / d(price) / 10n) * 10n;
    return this.core.place(k, this.item(k, tokenId, "BUY", amount, shares, type));
  }

  /** A market SELL of `size` shares with the worst price `price`. */
  sell(k: SimApiKey, tokenId: string, size: string, price: string, type: "FOK" | "FAK" = "FAK"): Promise<SubmitBody> {
    const shares = d(size);
    return this.core.place(k, this.item(k, tokenId, "SELL", shares, (shares * d(price)) / ONE, type));
  }

  order(id: string) {
    return this.core.orders.get(id.toLowerCase())!;
  }

  /** Moves the fake clock and runs the periodic work. */
  advance(ms: number): void {
    this.clock += ms;
    this.core.tick();
  }

  async close(): Promise<void> {
    await this.core.close();
  }
}

/** Records observer change-sets. */
export class RecordingObserver implements SimObserver {
  readonly sets: { op: string; changes: SimChange[] }[] = [];
  private cur: SimChange[] = [];

  change(c: SimChange): void {
    this.cur.push(c);
  }

  commit(op: string): void {
    this.sets.push({ op, changes: this.cur });
    this.cur = [];
  }
}

/** Seeded PRNG (mulberry32). */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
