import { randomUUID } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";
import { getAddress } from "viem";
import type { Address, Hex, Side } from "../types.js";
import type {
  SimCoreSnapshot,
  SimMarket,
  SimOrder,
  SimOrderState,
  SimTrade,
  SimTradeState,
} from "../sim/exchange/core.js";
import type {
  SimChange,
  SimLedgerKind,
  SimPosition,
  SimResolution,
  SimWallet,
  SimWalletsSnapshot,
} from "../sim/wallets.js";
import { decodeBig, encodeBig } from "./codec.js";
import type { PaperLedgerResult } from "./types.js";

/**
 * Postgres side of the paper venue: row shapes of a committed change-set, the batch write (one
 * transaction, epoch-fenced), the load at start (dead-man cutoff, then the whole state as a `SimCoreSnapshot`) and
 * the retention of closed orders / old trades.
 *
 * Every write is an upsert keyed like the table, so merging several change-sets "last wins" per key is the same as
 * writing them one by one. Rows are plain JSON (bigints as decimal strings) and go to Postgres as one
 * `jsonb_to_recordset` parameter per table. Timestamps travel as epoch ms (the client returns them as strings).
 */

/** The row is removed (a position or a claim that went to zero). */
type Del = { del: true };

export interface WalletRow {
  address: string;
  account_id: string | null;
  cash: string;
  pending: string;
}
export interface PositionRow {
  address: string;
  token_id: string;
  condition_id: string;
  outcome: string;
  outcome_index: number;
  neg_risk: boolean;
  slug: string | null;
  end_date_ms: number | null;
  size: string;
  cost: string;
}
export interface OrderRow {
  id: string;
  seq: number;
  address: string;
  api_key: string;
  token_id: string;
  side: Side;
  price: string;
  original_size: string;
  size_matched: string;
  maker_amount: string;
  taker_amount: string;
  type: string;
  expiration: number;
  post_only: boolean;
  status: string;
  queue_ahead: string;
  t_match_ms: number | null;
  delayed_until_ms: number | null;
  created_at_ms: number;
  condition_id: string;
  associate_trades: string[];
}
export interface TradeRow {
  id: string;
  taker_order_id: string;
  address: string;
  token_id: string;
  side: Side;
  price: string;
  size: string;
  fee: string;
  cash_delta: string;
  trader_side: "TAKER" | "MAKER";
  status: string;
  match_time_ms: number;
  confirmed_at_ms: number | null;
  maker_orders: unknown;
  condition_id: string;
  transaction_hash: string;
  state: unknown;
}
export interface ClaimRow {
  address: string;
  token_id: string;
  book_side: "bids" | "asks";
  price: string;
  claimed: string;
}
export interface ResolutionRow {
  condition_id: string;
  payouts: string[];
  token_ids: string[];
  voided: boolean;
}
export interface MarketRow {
  condition_id: string;
  market: unknown;
}
export interface LedgerRow {
  id: string;
  address: string;
  kind: SimLedgerKind;
  /** Signed: withdraw is negative. */
  amount: string;
  op_id: string | null;
  request_hash: string | null;
  result: unknown;
  ts_ms: number;
}

/** One change-set (or a merge of several) as rows. */
export interface Rows {
  wallets: Map<string, WalletRow>;
  positions: Map<string, PositionRow | (Del & { address: string; token_id: string })>;
  orders: Map<string, OrderRow>;
  trades: Map<string, TradeRow>;
  claims: Map<string, ClaimRow | (Del & Omit<ClaimRow, "claimed">)>;
  resolutions: Map<string, ResolutionRow>;
  markets: Map<string, MarketRow>;
  ledger: LedgerRow[];
  /** address → epoch ms. */
  heartbeats: Map<string, number>;
  /** address → epoch ms. */
  closes: Map<string, number>;
  /** Market rows to prune (lower-case condition id → min age, ms), re-checked in the transaction (`pruneCandidates`). */
  prunes: Map<string, number>;
}

export function emptyRows(): Rows {
  return {
    wallets: new Map(),
    positions: new Map(),
    orders: new Map(),
    trades: new Map(),
    claims: new Map(),
    resolutions: new Map(),
    markets: new Map(),
    ledger: [],
    heartbeats: new Map(),
    closes: new Map(),
    prunes: new Map(),
  };
}

/** `into` ← `from`, later values win per key; ledger rows append. */
export function mergeRows(into: Rows, from: Rows): Rows {
  for (const k of [
    "wallets",
    "positions",
    "orders",
    "trades",
    "claims",
    "resolutions",
    "markets",
    "heartbeats",
    "closes",
    "prunes",
  ] as const) {
    const dst = into[k] as Map<string, unknown>;
    for (const [key, v] of from[k] as Map<string, unknown>) dst.set(key, v);
  }
  into.ledger.push(...from.ledger);
  return into;
}

function rowCount(r: Rows): number {
  return (
    r.wallets.size +
    r.positions.size +
    r.orders.size +
    r.trades.size +
    r.claims.size +
    r.resolutions.size +
    r.markets.size +
    r.ledger.length +
    r.heartbeats.size +
    r.closes.size +
    r.prunes.size
  );
}

/* ------------------------------------------------------------ serialization */

const s = (v: bigint) => v.toString();
const bookSideOf = (side: Side): "bids" | "asks" => (side === "BUY" ? "bids" : "asks");

function marketRow(m: SimMarket): MarketRow {
  return { condition_id: m.conditionId, market: encodeBig(m) };
}

function walletRow(w: SimWallet, accountId: string | null): WalletRow {
  return { address: w.address, account_id: accountId, cash: s(w.cash), pending: s(w.pending) };
}

export function positionRow(
  address: Address,
  p: SimPosition,
): PositionRow | (Del & { address: string; token_id: string }) {
  if (p.size <= 0n) return { del: true, address, token_id: p.tokenId };
  return {
    address,
    token_id: p.tokenId,
    condition_id: p.conditionId,
    outcome: p.outcome,
    outcome_index: p.outcomeIndex,
    neg_risk: p.negRisk,
    slug: p.slug,
    end_date_ms: p.endDate === null ? null : Date.parse(p.endDate),
    size: s(p.size),
    cost: s(p.cost < 0n ? 0n : p.cost),
  };
}

export function orderRow(o: SimOrder): OrderRow {
  return {
    id: o.id,
    seq: o.seq,
    address: o.wallet,
    api_key: o.owner,
    token_id: o.tokenId,
    side: o.side,
    price: s(o.price),
    original_size: s(o.originalSize),
    size_matched: s(o.sizeMatched),
    maker_amount: s(o.makerAmount),
    taker_amount: s(o.takerAmount),
    type: o.orderType,
    expiration: o.expiration,
    post_only: o.postOnly,
    status: o.status,
    queue_ahead: s(o.queueAhead),
    t_match_ms: o.tMatch,
    delayed_until_ms: o.delayedUntil,
    created_at_ms: o.createdAt,
    condition_id: o.market.conditionId,
    associate_trades: [...o.associateTrades],
  };
}

/** The paper wallet of a trade (isolate: exactly one internal wallet takes part). */
function tradeWallet(t: SimTrade): Address {
  if (t.takerOwner !== null) return t.takerWallet;
  return t.deltas[0]?.wallet ?? t.makers[0]!.wallet;
}

export function tradeRow(t: SimTrade): TradeRow {
  const wallet = tradeWallet(t);
  const own = t.deltas.filter((d) => d.wallet === wallet);
  const { market, ...rest } = t;
  return {
    id: t.id,
    taker_order_id: t.takerOrderId,
    address: wallet,
    token_id: t.assetId,
    side: t.side,
    price: t.price,
    size: s(t.size),
    fee: s(own.reduce((a, d) => a + d.fee, 0n)),
    cash_delta: s(own.reduce((a, d) => a + d.d.cash, 0n)),
    trader_side: t.takerOwner !== null ? "TAKER" : "MAKER",
    status: t.status,
    match_time_ms: t.matchTime,
    confirmed_at_ms: t.status === "CONFIRMED" ? t.lastUpdate : null,
    maker_orders: encodeBig(t.makers),
    condition_id: market.conditionId,
    transaction_hash: t.transactionHash,
    state: encodeBig({ ...rest, conditionId: market.conditionId }),
  };
}

function resolutionRow(r: SimResolution): ResolutionRow {
  return { condition_id: r.conditionId, payouts: r.payouts.map(s), token_ids: [...r.tokenIds], voided: r.voided };
}

/** Context of the ledger row an RPC is about to produce (idempotency key and the account of a new wallet). */
export interface LedgerContext {
  opId: string | null;
  requestHash: string | null;
  /** Filled when the ledger change is serialized: what the RPC returns and a replay gets back. */
  result?: PaperLedgerResult;
}

/**
 * Turns the live objects of an operation into rows when the operation commits (objects keep changing afterwards).
 * Also decides which markets need a `paper_markets` row: the first time an order / trade / position of the market is
 * written by this worker, and whenever `touchMarket` says it changed.
 */
export class RowSerializer {
  /** Condition ids (lower case) whose current market row this worker wrote. */
  readonly persistedMarkets = new Set<string>();
  ledgerContext: LedgerContext | null = null;

  constructor(
    private readonly o: {
      accountOf: (address: Address) => string | null;
      marketOf: (conditionId: string) => SimMarket | undefined;
      now: () => number;
    },
  ) {}

  /** Live objects of the current operation, keyed like the rows. */
  readonly pending = {
    wallets: new Map<string, SimWallet>(),
    positions: new Map<string, { address: Address; p: SimPosition }>(),
    orders: new Map<string, SimOrder>(),
    trades: new Map<string, SimTrade>(),
    markets: new Map<string, SimMarket>(),
    rows: emptyRows(),
  };

  get empty(): boolean {
    const p = this.pending;
    return p.wallets.size + p.positions.size + p.orders.size + p.trades.size + p.markets.size + rowCount(p.rows) === 0;
  }

  add(c: SimChange): void {
    const p = this.pending;
    switch (c.kind) {
      case "wallet":
        p.wallets.set(c.wallet.address, c.wallet);
        return;
      case "position":
        p.positions.set(`${c.address}|${c.position.tokenId}`, { address: c.address, p: c.position });
        return;
      case "order":
        p.orders.set(c.order.id, c.order);
        return;
      case "trade":
        p.trades.set(c.trade.id, c.trade);
        return;
      case "claim": {
        const base = { address: c.address, token_id: c.tokenId, book_side: bookSideOf(c.bookSide), price: s(c.price) };
        p.rows.claims.set(
          `${c.address}|${c.tokenId}|${c.bookSide}|${c.price}`,
          c.claimed > 0n ? { ...base, claimed: s(c.claimed) } : { ...base, del: true },
        );
        return;
      }
      case "resolution": {
        p.rows.resolutions.set(c.resolution.conditionId.toLowerCase(), resolutionRow(c.resolution));
        const m = this.o.marketOf(c.resolution.conditionId);
        if (m) this.touchMarket(m);
        return;
      }
      case "ledger": {
        const ctx = this.ledgerContext;
        const ts = this.o.now();
        const cash = p.wallets.get(c.address)?.cash ?? null;
        const result: PaperLedgerResult | null =
          ctx?.opId && cash !== null ? { opId: ctx.opId, kind: c.ledger, amount: c.amount, cash, ts } : null;
        if (ctx && result) ctx.result = result;
        p.rows.ledger.push({
          id: randomUUID(),
          address: c.address,
          kind: c.ledger,
          amount: s(c.ledger === "withdraw" ? -c.amount : c.amount),
          op_id: ctx?.opId ?? null,
          request_hash: ctx?.requestHash ?? null,
          result: result ? encodeBig(result) : null,
          ts_ms: ts,
        });
        return;
      }
    }
  }

  /** The market changed (params, state, resolution): its row is written with the operation. */
  touchMarket(m: SimMarket): void {
    this.pending.markets.set(m.conditionId.toLowerCase(), m);
  }

  heartbeat(address: Address, at: number): void {
    this.pending.rows.heartbeats.set(address, at);
  }

  close(address: Address, at: number): void {
    this.pending.rows.closes.set(address, at);
  }

  /**
   * Prunes market rows. From here on the markets count as not persisted, so any later change-set that needs one
   * writes it again (a fresh `updated_at`, which the delete skips): the delete runs last in its transaction and
   * re-checks that nothing references the row, so no order, trade or position is ever left without its market.
   */
  pruneMarkets(conditionIds: readonly string[], olderThanMs: number): void {
    for (const id of conditionIds) {
      const k = id.toLowerCase();
      this.persistedMarkets.delete(k);
      this.pending.rows.prunes.set(k, olderThanMs);
    }
  }

  /** Rows of the operation; resets the pending state. */
  take(): Rows {
    const p = this.pending;
    const rows = p.rows;
    const needMarket = (m: SimMarket) => {
      const k = m.conditionId.toLowerCase();
      if (!this.persistedMarkets.has(k)) p.markets.set(k, m);
    };
    for (const w of p.wallets.values()) rows.wallets.set(w.address, walletRow(w, this.o.accountOf(w.address)));
    for (const [k, { address, p: pos }] of p.positions) {
      rows.positions.set(k, positionRow(address, pos));
      const m = this.o.marketOf(pos.conditionId);
      if (m) needMarket(m);
    }
    for (const o of p.orders.values()) {
      rows.orders.set(o.id, orderRow(o));
      needMarket(o.market);
    }
    for (const t of p.trades.values()) {
      rows.trades.set(t.id, tradeRow(t));
      needMarket(t.market);
    }
    for (const [k, m] of p.markets) {
      rows.markets.set(k, marketRow(m));
      this.persistedMarkets.add(k);
    }
    p.wallets.clear();
    p.positions.clear();
    p.orders.clear();
    p.trades.clear();
    p.markets.clear();
    p.rows = emptyRows();
    return rows;
  }
}

/* ------------------------------------------------------------ Postgres */

/** Another worker (a newer epoch) owns the paper tables: this one must stop writing. */
export class FencedError extends Error {
  override readonly name = "FencedError";
}

const j = (rows: unknown[]) => JSON.stringify(rows);

/** Claims the paper tables for a new worker: `epoch + 1`, which fences every older writer. */
export async function bumpEpoch(sql: Sql): Promise<bigint> {
  const r = await sql<{ epoch: bigint }[]>`
    insert into paper_meta (id, epoch) values (1, 1)
    on conflict (id) do update set epoch = paper_meta.epoch + 1
    returning epoch`;
  return r[0]!.epoch;
}

async function checkEpoch(tx: TransactionSql, epoch: bigint): Promise<void> {
  const r = await tx<{ epoch: bigint }[]>`select epoch from paper_meta where id = 1 for share`;
  const cur = r[0]?.epoch;
  if (cur !== epoch) throw new FencedError(`paper_meta.epoch is ${String(cur)}, this worker holds ${epoch}`);
}

/** Writes merged change-sets in one transaction (epoch-checked first). */
export async function writeRows(
  sql: Sql,
  epoch: bigint,
  r: Rows,
  hook?: (tx: TransactionSql) => Promise<void>,
): Promise<void> {
  await sql.begin(async (tx) => {
    await checkEpoch(tx, epoch);
    if (r.wallets.size) {
      await tx`
        insert into paper_wallets (address, account_id, cash_micros, pending_micros)
        select x.address, x.account_id, x.cash, x.pending
        from jsonb_to_recordset(${j([...r.wallets.values()])}::jsonb) as x(address text, account_id uuid, cash int8, pending int8)
        on conflict (address) do update set cash_micros = excluded.cash_micros, pending_micros = excluded.pending_micros, updated_at = now()`;
    }
    if (r.markets.size) {
      await tx`
        insert into paper_markets (condition_id, market)
        select x.condition_id, x.market from jsonb_to_recordset(${j([...r.markets.values()])}::jsonb) as x(condition_id text, market jsonb)
        on conflict (condition_id) do update set market = excluded.market, updated_at = now()`;
    }
    const positions = [...r.positions.values()];
    const posUp = positions.filter((p): p is PositionRow => !("del" in p));
    const posDel = positions.filter((p) => "del" in p);
    if (posUp.length) {
      await tx`
        insert into paper_positions (address, token_id, condition_id, outcome, outcome_index, neg_risk, slug, end_date, size_micros, cost_micros)
        select x.address, x.token_id, x.condition_id, x.outcome, x.outcome_index, x.neg_risk, x.slug,
               case when x.end_date_ms is null then null else to_timestamp(x.end_date_ms / 1000.0) end, x.size, x.cost
        from jsonb_to_recordset(${j(posUp)}::jsonb) as x(address text, token_id text, condition_id text, outcome text, outcome_index int2,
             neg_risk bool, slug text, end_date_ms float8, size int8, cost int8)
        on conflict (address, token_id) do update set size_micros = excluded.size_micros, cost_micros = excluded.cost_micros,
             condition_id = excluded.condition_id, outcome = excluded.outcome, outcome_index = excluded.outcome_index,
             neg_risk = excluded.neg_risk, slug = excluded.slug, end_date = excluded.end_date`;
    }
    if (posDel.length) {
      await tx`
        delete from paper_positions p using jsonb_to_recordset(${j(posDel)}::jsonb) as x(address text, token_id text)
        where p.address = x.address and p.token_id = x.token_id`;
    }
    if (r.orders.size) {
      await tx`
        insert into paper_orders (id, seq, address, api_key, token_id, side, price_micros, original_size, size_matched, maker_amount,
             taker_amount, type, expiration, post_only, status, queue_ahead, t_match, delayed_until, created_at, updated_at,
             condition_id, associate_trades)
        select x.id, x.seq, x.address, x.api_key, x.token_id, x.side, x.price, x.original_size, x.size_matched, x.maker_amount,
               x.taker_amount, x.type, x.expiration, x.post_only, x.status, x.queue_ahead,
               case when x.t_match_ms is null then null else to_timestamp(x.t_match_ms / 1000.0) end,
               case when x.delayed_until_ms is null then null else to_timestamp(x.delayed_until_ms / 1000.0) end,
               to_timestamp(x.created_at_ms / 1000.0), now(), x.condition_id, x.associate_trades
        from jsonb_to_recordset(${j([...r.orders.values()])}::jsonb) as x(id text, seq int8, address text, api_key text, token_id text,
             side text, price int8, original_size int8, size_matched int8, maker_amount int8, taker_amount int8, type text,
             expiration int8, post_only bool, status text, queue_ahead int8, t_match_ms float8, delayed_until_ms float8,
             created_at_ms float8, condition_id text, associate_trades jsonb)
        on conflict (id) do update set original_size = excluded.original_size, size_matched = excluded.size_matched,
             status = excluded.status, queue_ahead = excluded.queue_ahead, t_match = excluded.t_match,
             delayed_until = excluded.delayed_until, associate_trades = excluded.associate_trades, updated_at = now()`;
    }
    const claims = [...r.claims.values()];
    const claimUp = claims.filter((c): c is ClaimRow => !("del" in c));
    const claimDel = claims.filter((c) => "del" in c);
    if (claimUp.length) {
      await tx`
        insert into paper_claims (address, token_id, book_side, price_micros, claimed_micros)
        select x.address, x.token_id, x.book_side, x.price, x.claimed
        from jsonb_to_recordset(${j(claimUp)}::jsonb) as x(address text, token_id text, book_side text, price int8, claimed int8)
        on conflict (address, token_id, book_side, price_micros) do update set claimed_micros = excluded.claimed_micros`;
    }
    if (claimDel.length) {
      await tx`
        delete from paper_claims c using jsonb_to_recordset(${j(claimDel)}::jsonb) as x(address text, token_id text, book_side text, price int8)
        where c.address = x.address and c.token_id = x.token_id and c.book_side = x.book_side and c.price_micros = x.price`;
    }
    if (r.trades.size) {
      await tx`
        insert into paper_trades (id, taker_order_id, address, token_id, side, price, size, fee_micros, cash_delta_micros, trader_side,
             status, match_time, confirmed_at, maker_orders, condition_id, transaction_hash, state)
        select x.id, x.taker_order_id, x.address, x.token_id, x.side, x.price, x.size, x.fee, x.cash_delta, x.trader_side, x.status,
               to_timestamp(x.match_time_ms / 1000.0),
               case when x.confirmed_at_ms is null then null else to_timestamp(x.confirmed_at_ms / 1000.0) end,
               x.maker_orders, x.condition_id, x.transaction_hash, x.state
        from jsonb_to_recordset(${j([...r.trades.values()])}::jsonb) as x(id text, taker_order_id text, address text, token_id text,
             side text, price text, size int8, fee int8, cash_delta int8, trader_side text, status text, match_time_ms float8,
             confirmed_at_ms float8, maker_orders jsonb, condition_id text, transaction_hash text, state jsonb)
        on conflict (id) do update set status = excluded.status, confirmed_at = excluded.confirmed_at, state = excluded.state`;
    }
    if (r.resolutions.size) {
      await tx`
        insert into paper_resolutions (condition_id, payouts, token_ids, voided)
        select x.condition_id, x.payouts, array(select jsonb_array_elements_text(x.token_ids)), x.voided
        from jsonb_to_recordset(${j([...r.resolutions.values()])}::jsonb) as x(condition_id text, payouts jsonb, token_ids jsonb, voided bool)
        on conflict (condition_id) do nothing`;
    }
    if (r.ledger.length) {
      await tx`
        insert into paper_ledger (id, address, kind, amount_micros, op_id, request_hash, result, ts)
        select x.id, x.address, x.kind, x.amount, x.op_id, x.request_hash, x.result, to_timestamp(x.ts_ms / 1000.0)
        from jsonb_to_recordset(${j(r.ledger)}::jsonb) as x(id uuid, address text, kind text, amount int8, op_id text,
             request_hash text, result jsonb, ts_ms float8)`;
      await tx`
        update paper_wallets w set deposited_micros = w.deposited_micros + d.dep, withdrawn_micros = w.withdrawn_micros + d.wd
        from (
          select x.address,
                 sum(case when x.kind in ('init', 'deposit') then x.amount else 0 end) as dep,
                 sum(case when x.kind = 'withdraw' then -x.amount else 0 end) as wd
          from jsonb_to_recordset(${j(r.ledger)}::jsonb) as x(address text, kind text, amount int8)
          group by x.address
        ) d
        where w.address = d.address`;
    }
    if (r.heartbeats.size) {
      const hb = [...r.heartbeats].map(([address, ms]) => ({ address, ms }));
      await tx`
        update paper_wallets w set last_heartbeat_at = to_timestamp(x.ms / 1000.0)
        from jsonb_to_recordset(${j(hb)}::jsonb) as x(address text, ms float8) where w.address = x.address`;
    }
    if (r.closes.size) {
      const cl = [...r.closes].map(([address, ms]) => ({ address, ms }));
      await tx`
        update paper_wallets w set closed_at = coalesce(w.closed_at, to_timestamp(x.ms / 1000.0))
        from jsonb_to_recordset(${j(cl)}::jsonb) as x(address text, ms float8) where w.address = x.address`;
    }
    if (r.prunes.size) {
      const pr = [...r.prunes].map(([id, ms]) => ({ id, secs: ms / 1000 }));
      await tx`
        delete from paper_markets m
        using jsonb_to_recordset(${j(pr)}::jsonb) as x(id text, secs float8)
        where lower(m.condition_id) = x.id and m.updated_at < now() - make_interval(secs => x.secs) and ${unreferenced(tx)}`;
    }
    await hook?.(tx);
  });
}

/** No order, trade or open position of the market `m` is stored (its row can go). */
const unreferenced = (q: Sql | TransactionSql) => q`
  not exists (select 1 from paper_orders o where lower(o.condition_id) = lower(m.condition_id))
  and not exists (select 1 from paper_trades t where lower(t.condition_id) = lower(m.condition_id))
  and not exists (select 1 from paper_positions p where lower(p.condition_id) = lower(m.condition_id) and p.size_micros > 0)`;

/**
 * Market rows that can be pruned: closed or resolved for longer than `olderThanMs` (default 7 days)
 * and referenced by no stored order, trade or open position. The delete itself goes through the commit queue
 * (`RowSerializer.pruneMarkets`).
 */
export async function pruneCandidates(sql: Sql, olderThanMs = 7 * DAY): Promise<string[]> {
  const r = await sql<{ id: string }[]>`
    select lower(m.condition_id) as id from paper_markets m
    left join paper_resolutions r on lower(r.condition_id) = lower(m.condition_id)
    where (coalesce((m.market->>'closed')::boolean, false) or r.condition_id is not null)
      and m.updated_at < now() - make_interval(secs => ${olderThanMs / 1000})
      and (r.resolved_at is null or r.resolved_at < now() - make_interval(secs => ${olderThanMs / 1000}))
      and ${unreferenced(sql)}`;
  return r.map((x) => x.id);
}

/** A stored ledger result by idempotency key. */
export async function ledgerByOp(
  sql: Sql,
  opId: string,
): Promise<{ requestHash: string | null; result: PaperLedgerResult | null } | null> {
  const r = await sql<
    { request_hash: string | null; result: unknown }[]
  >`select request_hash, result from paper_ledger where op_id = ${opId}`;
  if (!r[0]) return null;
  return { requestHash: r[0].request_hash, result: r[0].result ? decodeBig<PaperLedgerResult>(r[0].result) : null };
}

export async function accountExists(sql: Sql, accountId: string): Promise<boolean> {
  const r = await sql`select 1 from accounts where id = ${accountId}::uuid`;
  return r.length > 0;
}

export interface LoadOptions {
  /** Dead-man cutoff: a wallet whose last heartbeat is older loses its live orders at load (default 15 s). */
  deadManMs?: number;
  /** Closed orders younger than this are loaded (default 7 days, the retention). */
  closedOrdersMs?: number;
  /** Trades younger than this are loaded (default 30 days, the retention). */
  tradesMs?: number;
  /** At most this many closed orders are loaded, the latest first (default `KEEP_CLOSED_ORDERS`). */
  maxClosedOrders?: number;
  /** At most this many settled trades are loaded, the latest first (default `KEEP_SETTLED_TRADES`). */
  maxSettledTrades?: number;
}

/**
 * How many finished rows the worker holds in memory, over all wallets. Postgres keeps every row for the whole
 * retention period, but a bot that requotes every second closes tens of thousands of orders a day: loading a week of
 * them does not fit the worker's heap, and it would then crash on every start. The engine only asks for recent ones.
 */
export const KEEP_CLOSED_ORDERS = 50_000;
export const KEEP_SETTLED_TRADES = 20_000;

export interface LoadedState {
  snapshot: SimCoreSnapshot;
  /** address (checksummed) → account id. */
  accounts: Map<string, string | null>;
  /** Closed wallets, lower-case addresses. */
  closed: Set<string>;
  /** Markets loaded from `paper_markets` (lower-case condition ids). */
  markets: Set<string>;
  /** Wallets whose live orders the dead-man cutoff cancelled. */
  deadMan: string[];
  /** Last heartbeat (epoch ms) of the open wallets that have one after the cutoff, by checksummed address. */
  heartbeats: Map<string, number>;
  /** Orders / trades dropped because their market row is missing (should be empty). */
  skipped: number;
}

const DAY = 86_400_000;
const num = (v: bigint | null): number | null => (v === null ? null : Number(v));

/**
 * Applies the dead-man cutoff (epoch-checked) and reads the whole venue state. Call after `bumpEpoch`, before the
 * worker listens.
 */
export async function loadState(sql: Sql, epoch: bigint, o: LoadOptions = {}): Promise<LoadedState> {
  const deadManMs = o.deadManMs ?? 15_000;
  let deadMan: string[] = [];
  await sql.begin(async (tx) => {
    await checkEpoch(tx, epoch);
    const stale = await tx<{ address: string }[]>`
      update paper_wallets set last_heartbeat_at = null
      where last_heartbeat_at is not null and last_heartbeat_at < now() - make_interval(secs => ${deadManMs / 1000})
      returning address`;
    deadMan = stale.map((r) => r.address);
    if (deadMan.length) {
      await tx`update paper_orders set status = 'CANCELED', updated_at = now() where status in ('LIVE', 'DELAYED') and address = any(${deadMan})`;
    }
  });

  const [wallets, positions, orders, trades, claims, resolutions, markets, seqRow] = await Promise.all([
    sql<
      {
        address: string;
        account_id: string | null;
        cash_micros: bigint;
        pending_micros: bigint;
        closed: boolean;
        heartbeat_ms: bigint | null;
      }[]
    >`
      select address, account_id, cash_micros, pending_micros, closed_at is not null as closed,
             (extract(epoch from last_heartbeat_at) * 1000)::int8 as heartbeat_ms
      from paper_wallets`,
    sql<
      {
        address: string;
        token_id: string;
        condition_id: string;
        outcome: string;
        outcome_index: number;
        neg_risk: boolean;
        slug: string | null;
        end_ms: bigint | null;
        size_micros: bigint;
        cost_micros: bigint;
      }[]
    >`select address, token_id, condition_id, outcome, outcome_index, neg_risk, slug, (extract(epoch from end_date) * 1000)::int8 as end_ms,
             size_micros, cost_micros from paper_positions where size_micros > 0`,
    sql<
      {
        id: string;
        seq: bigint;
        address: string;
        api_key: string;
        token_id: string;
        side: Side;
        price_micros: bigint;
        original_size: bigint;
        size_matched: bigint;
        maker_amount: bigint;
        taker_amount: bigint;
        type: string;
        expiration: bigint;
        post_only: boolean;
        status: string;
        queue_ahead: bigint;
        t_match_ms: bigint | null;
        delayed_until_ms: bigint | null;
        created_ms: bigint;
        condition_id: string | null;
        associate_trades: string[];
      }[]
    >`select id, seq, address, api_key, token_id, side, price_micros, original_size, size_matched, maker_amount, taker_amount, type,
             expiration, post_only, status, queue_ahead, (extract(epoch from t_match) * 1000)::int8 as t_match_ms,
             (extract(epoch from delayed_until) * 1000)::int8 as delayed_until_ms, (extract(epoch from created_at) * 1000)::int8 as created_ms,
             condition_id, associate_trades
      from paper_orders
      where status in ('LIVE', 'DELAYED') or id in (
        select id from paper_orders
        where status not in ('LIVE', 'DELAYED') and updated_at > now() - make_interval(secs => ${(o.closedOrdersMs ?? 7 * DAY) / 1000})
        order by updated_at desc, seq desc limit ${o.maxClosedOrders ?? KEEP_CLOSED_ORDERS})
      order by seq`,
    sql<{ state: unknown }[]>`
      select state from paper_trades
      where state is not null and (status in ('MATCHED', 'MINED', 'RETRYING') or id in (
        select id from paper_trades
        where status not in ('MATCHED', 'MINED', 'RETRYING') and match_time > now() - make_interval(secs => ${(o.tradesMs ?? 30 * DAY) / 1000})
        order by match_time desc, id desc limit ${o.maxSettledTrades ?? KEEP_SETTLED_TRADES}))
      order by match_time, id`,
    sql<{ address: string; token_id: string; book_side: string; price_micros: bigint; claimed_micros: bigint }[]>`
      select address, token_id, book_side, price_micros, claimed_micros from paper_claims where claimed_micros > 0`,
    sql<{ condition_id: string; payouts: string[]; token_ids: string[]; voided: boolean }[]>`
      select condition_id, payouts, token_ids, voided from paper_resolutions`,
    sql<{ condition_id: string; market: unknown }[]>`select condition_id, market from paper_markets`,
    sql<{ seq: bigint | null }[]>`select max(seq) as seq from paper_orders`,
  ]);

  const byMarket = new Map<string, SimMarket>();
  for (const r of markets) byMarket.set(r.condition_id.toLowerCase(), decodeBig<SimMarket>(r.market));

  const posBy = new Map<string, SimPosition[]>();
  for (const p of positions) {
    const list = posBy.get(p.address) ?? [];
    list.push({
      tokenId: p.token_id,
      conditionId: p.condition_id as Hex,
      outcome: p.outcome,
      outcomeIndex: p.outcome_index,
      negRisk: p.neg_risk,
      slug: p.slug,
      endDate: p.end_ms === null ? null : new Date(Number(p.end_ms)).toISOString(),
      size: p.size_micros,
      cost: p.cost_micros,
    });
    posBy.set(p.address, list);
  }

  const walletsSnap: SimWalletsSnapshot = {
    wallets: wallets.map((w) => ({
      address: getAddress(w.address),
      cash: w.cash_micros,
      pending: w.pending_micros,
      approvalsOk: true,
      positions: posBy.get(w.address) ?? [],
    })),
    resolutions: resolutions.map((r) => ({
      conditionId: r.condition_id as Hex,
      tokenIds: [...r.token_ids],
      payouts: r.payouts.map((x) => BigInt(x)),
      voided: r.voided,
    })),
  };

  let skipped = 0;
  const orderStates: SimOrderState[] = [];
  for (const r of orders) {
    const m = r.condition_id ? byMarket.get(r.condition_id.toLowerCase()) : undefined;
    if (!m) {
      skipped++;
      continue;
    }
    orderStates.push({
      id: r.id as Hex,
      owner: r.api_key,
      wallet: getAddress(r.address),
      tokenId: r.token_id,
      tokenIndex: m.tokens.findIndex((t) => t.tokenId === r.token_id),
      side: r.side,
      orderType: r.type as SimOrderState["orderType"],
      postOnly: r.post_only,
      price: r.price_micros,
      makerAmount: r.maker_amount,
      takerAmount: r.taker_amount,
      originalSize: r.original_size,
      sizeMatched: r.size_matched,
      status: r.status as SimOrderState["status"],
      createdAt: Number(r.created_ms),
      expiration: Number(r.expiration),
      associateTrades: [...r.associate_trades],
      queueAhead: r.queue_ahead,
      seq: Number(r.seq),
      tMatch: num(r.t_match_ms),
      delayedUntil: num(r.delayed_until_ms),
      conditionId: m.conditionId,
    });
  }
  const tradeStates: SimTradeState[] = [];
  for (const r of trades) {
    const t = decodeBig<SimTradeState>(r.state);
    if (!byMarket.has(t.conditionId.toLowerCase())) {
      skipped++;
      continue;
    }
    tradeStates.push(t);
  }

  return {
    snapshot: {
      seq: Number(seqRow[0]?.seq ?? 0n),
      markets: [...byMarket.values()],
      wallets: walletsSnap,
      orders: orderStates,
      trades: tradeStates,
      claims: claims.map((c) => ({
        wallet: getAddress(c.address),
        tokenId: c.token_id,
        bookSide: c.book_side === "bids" ? "BUY" : "SELL",
        price: c.price_micros,
        claimed: c.claimed_micros,
      })),
    },
    accounts: new Map(wallets.map((w) => [getAddress(w.address), w.account_id])),
    closed: new Set(wallets.filter((w) => w.closed).map((w) => w.address.toLowerCase())),
    markets: new Set(byMarket.keys()),
    deadMan,
    heartbeats: new Map(
      wallets
        .filter((w) => !w.closed && w.heartbeat_ms !== null)
        .map((w) => [getAddress(w.address), Number(w.heartbeat_ms)]),
    ),
    skipped,
  };
}

/** Retention: closed orders after 7 days, trades after 30 days (settled ones only). */
export async function retention(
  sql: Sql,
  epoch: bigint,
  o: { closedOrdersMs?: number; tradesMs?: number } = {},
): Promise<{ orders: number; trades: number }> {
  let out = { orders: 0, trades: 0 };
  await sql.begin(async (tx) => {
    await checkEpoch(tx, epoch);
    const ord = await tx`
      delete from paper_orders where status not in ('LIVE', 'DELAYED')
        and updated_at < now() - make_interval(secs => ${(o.closedOrdersMs ?? 7 * DAY) / 1000})`;
    const tr = await tx`
      delete from paper_trades where status in ('CONFIRMED', 'FAILED')
        and match_time < now() - make_interval(secs => ${(o.tradesMs ?? 30 * DAY) / 1000})`;
    out = { orders: ord.count, trades: tr.count };
  });
  return out;
}
