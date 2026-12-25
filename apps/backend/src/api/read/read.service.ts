import { Injectable } from "@nestjs/common";
import {
  toDec,
  type Account,
  type ActivityItem,
  type AggregatedEquityPoint,
  type Bot,
  type BotLog,
  type BotLogsQuery,
  type BotMarker,
  type BudgetLedgerEntry,
  type EquityPoint,
  type Market,
  type Notification,
  type Order,
  type Page,
  type TradesPage,
  type TradesSummary,
  type Period,
  type PeriodMetrics,
  type Position,
  type PositionStatus,
  type RoiPoint,
  type StrategySummary,
  type SystemState,
  type Trade,
  type TradeKindFilter,
  type OrderStatus,
  type PaperLedgerEntry,
  type PaperLedgerKind,
  type Scope,
  type BotGroup,
  type GroupParam,
  ACTIVE_BOT_STATUSES,
  sortGroups,
  DEFAULT_SCOPE,
  PAPER_LEDGER_LIMIT_DEFAULT,
  PAPER_LEDGER_LIMIT_MAX,
  ratio,
  parseDec,
  tryParseDec,
} from "@astra/shared";
import { and, asc, desc, eq, gte, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { KEYS } from "../../bus/keys.js";
import { readLiveAccounts, readLiveBots, readLivePrices } from "../../bus/live.js";
import { clampLimit, decodeCursor, toPage, type Cursor } from "../../common/cursor.js";
import { ApiError, notFound } from "../../common/errors.js";
import { UUID_RE } from "../../common/ids.js";
import { periodStart, startOfLocalDay } from "../../common/time.js";
import { applyLiveCash, loadAccounts } from "../../db/account-view.js";
import { isGroupBot, isScopeBot, scopeBotIds } from "../../db/scope.js";
import * as p from "../../db/schema-partitioned.js";
import * as s from "../../db/schema.js";
import { getOfferedStrategy, offeredStrategies } from "../../strategies/registry.js";
import { ApiContext } from "../context.js";
import {
  PERIOD_BUCKET,
  PERIOD_BUCKET_MS,
  aggregateEquity,
  periodMetrics,
  roiSeries,
  type DrawdownScan,
  type SeriesPoint,
} from "./analytics.js";
import {
  OPEN_ORDER_STATUSES,
  reservedOf,
  toActivity,
  toBot,
  toBotLog,
  toEquityPoint,
  toLedgerEntry,
  toMarket,
  toNotification,
  toOrder,
  toPosition,
  toSystemState,
  toTrade,
  type BotDerived,
} from "./mappers.js";

/** `timestamptz` → ISO string with microseconds (keyset cursors must not lose precision). */
const tsKey = (col: AnyPgColumn) => sql<string>`to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
/** Rows strictly after the cursor in `(ts desc, id desc)` order. */
const afterCursor = (ts: AnyPgColumn, id: AnyPgColumn, c: Cursor) =>
  sql`(${ts}, ${id}) < (${c.ts}::timestamptz, ${c.id}::uuid)`;
const likeEscape = (v: string) => `%${v.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

export const NOTIFICATIONS_LIMIT = 200;

/** Text of the 409 of a paper-only action on a live account. */
export const PAPER_ONLY = "Only paper accounts support virtual deposits and withdrawals";
/** Text of the 409 of a live-only action (credentials, approvals, test connection) on a paper account. */
export const LIVE_ONLY = "Paper accounts have no wallet, credentials or approvals";
export const actionNotAllowed = (reason: string) => new ApiError("ACTION_NOT_ALLOWED", reason, { reason });
const EXPORT_BATCH = 1000;

export interface TradeFilters {
  period?: Period | undefined;
  /** `fill` = fills only, `settlement` = every other kind (resolution, redeem), as `tradeMatchesKind`. */
  kind?: TradeKindFilter | undefined;
}

export interface LogFilters {
  levels?: readonly string[] | undefined;
  categories?: readonly string[] | undefined;
  search?: string | undefined;
  period?: Period | undefined;
}

/** Api-owned reads from Postgres. Every money value leaves as a `Dec` string. */
@Injectable()
export class ReadService {
  constructor(private readonly ctx: ApiContext) {}

  private get db() {
    return this.ctx.db;
  }

  /* ---------------------------------------------------------------- system */

  async settingsRow() {
    const [row] = await this.db.select().from(s.settings).where(eq(s.settings.id, 1));
    return row;
  }

  async systemState(): Promise<SystemState> {
    const [[st], settings, paper] = await Promise.all([
      this.db.select().from(s.systemState).where(eq(s.systemState.id, 1)),
      this.settingsRow(),
      this.ctx.redis.get(KEYS.enginePaper),
    ]);
    return { ...toSystemState(st, settings), ...paperState(paper) };
  }

  async timezone(): Promise<string> {
    return (await this.settingsRow())?.timezone ?? "UTC";
  }

  /* ---------------------------------------------------------------- accounts */

  async listAccounts(ids?: string[]): Promise<Account[]> {
    const accounts = await loadAccounts(this.db, ids);
    const live = await readLiveAccounts(
      this.ctx.redis,
      accounts.map((a) => a.id),
    );
    for (const a of accounts) {
      const l = live.get(a.id);
      if (l) applyLiveCash(a, l);
    }
    return accounts;
  }

  async getAccount(id: string): Promise<Account> {
    if (!UUID_RE.test(id)) throw notFound("Account");
    const [a] = await this.listAccounts([id]);
    if (!a) throw notFound("Account");
    return a;
  }

  /** Kind of a non-deleted account; a 404 when unknown. */
  async accountKind(id: string): Promise<Account["kind"]> {
    if (!UUID_RE.test(id)) throw notFound("Account");
    const [row] = await this.db
      .select({ kind: s.accounts.kind })
      .from(s.accounts)
      .where(and(eq(s.accounts.id, id), isNull(s.accounts.deletedAt)));
    if (!row) throw notFound("Account");
    return row.kind as Account["kind"];
  }

  /** The 409 of a live-only action (credentials, approvals, test connection) on a paper account. */
  async assertLiveAccount(id: string): Promise<void> {
    if ((await this.accountKind(id)) === "paper") throw actionNotAllowed(LIVE_ONLY);
  }

  /** The 409 of a paper-only action on a live account. */
  async assertPaperAccount(id: string): Promise<void> {
    if ((await this.accountKind(id)) !== "paper") throw actionNotAllowed(PAPER_ONLY);
  }

  /** Starting balance, virtual deposits, withdrawals and redeems of a paper account, newest first. */
  async paperLedger(
    accountId: string,
    q: { cursor?: string | undefined; limit?: number | undefined },
  ): Promise<Page<PaperLedgerEntry>> {
    if ((await this.accountKind(accountId)) !== "paper") throw notFound("Paper account");
    const limit = Math.min(Math.max(q.limit ?? PAPER_LEDGER_LIMIT_DEFAULT, 1), PAPER_LEDGER_LIMIT_MAX);
    const t = s.paperLedger;
    const rows = await this.db
      .select({ row: t, key: tsKey(t.ts) })
      .from(t)
      .innerJoin(s.paperWallets, eq(s.paperWallets.address, t.address))
      .where(
        and(
          eq(s.paperWallets.accountId, accountId),
          q.cursor ? afterCursor(t.ts, t.id, decodeCursor(q.cursor)) : undefined,
        ),
      )
      .orderBy(desc(t.ts), desc(t.id))
      .limit(limit + 1);
    return toPage(
      rows,
      limit,
      (r) => ({ ts: r.key, id: r.row.id }),
      (r) => ({
        id: r.row.id,
        kind: r.row.kind as PaperLedgerKind,
        amount: toDec(r.row.amountMicros),
        ts: r.row.ts.toISOString(),
      }),
    );
  }

  async isAccountNameAvailable(name: string, excludeId?: string): Promise<boolean> {
    const conds: SQL[] = [isNull(s.accounts.deletedAt), sql`lower(${s.accounts.name}) = lower(${name.trim()})`];
    if (excludeId && UUID_RE.test(excludeId)) conds.push(ne(s.accounts.id, excludeId));
    const rows = await this.db
      .select({ id: s.accounts.id })
      .from(s.accounts)
      .where(and(...conds))
      .limit(1);
    return rows.length === 0;
  }

  async unattributedPositions(accountId: string): Promise<Position[]> {
    // A paper account has no on-chain wallet: nothing is ever unattributed.
    if ((await this.accountKind(accountId)) === "paper") return [];
    const raw = await this.ctx.redis.get(KEYS.unattributed(accountId));
    if (!raw) return [];
    try {
      const v = JSON.parse(raw) as unknown;
      return Array.isArray(v) ? (v as Position[]) : [];
    } catch {
      return [];
    }
  }

  /* ---------------------------------------------------------------- markets & strategies */

  async listMarkets(q: { ids?: string[] | undefined; strategyId?: string | undefined }): Promise<Market[]> {
    const conds: SQL[] = [];
    if (q.ids) {
      if (q.ids.length === 0) return [];
      conds.push(inArray(s.markets.id, q.ids));
    }
    if (q.strategyId) {
      const strategy = getOfferedStrategy(q.strategyId, this.demoStrategies);
      if (!strategy) throw notFound("Strategy");
      const marketIds = strategy.markets.filter((m) => m.kind === "market").map((m) => m.id);
      const seriesIds = strategy.markets.filter((m) => m.kind === "series").map((m) => m.id);
      const any: SQL[] = [];
      if (marketIds.length > 0) any.push(inArray(s.markets.id, marketIds));
      if (seriesIds.length > 0)
        any.push(and(inArray(s.markets.seriesId, seriesIds), eq(s.markets.status, "open")) as SQL);
      if (any.length === 0) return [];
      conds.push(or(...any) as SQL);
    }
    const rows = await this.db
      .select()
      .from(s.markets)
      .where(conds.length > 0 ? and(...conds) : undefined)
      // The newest 2000 (a 15m series adds ~100 a day), returned oldest first.
      .orderBy(desc(s.markets.endDate))
      .limit(2000)
      .then((r) => r.reverse());
    const [live, paper] = await Promise.all([
      readLivePrices(
        this.ctx.redis,
        rows.filter((r) => r.status === "open").flatMap((r) => Object.values(r.tokenIds ?? {})),
      ),
      this.ctx.redis.get(KEYS.enginePaper),
    ]);
    const itodeMs = paperState(paper).takerDelayMs;
    return rows.map((r) => toMarket(r, live, itodeMs));
  }

  /** `DEMO_STRATEGIES`: the demo strategies are in the catalog. */
  private get demoStrategies(): boolean {
    return this.ctx.config.DEMO_STRATEGIES === "on";
  }

  async listStrategies(scope: Scope = DEFAULT_SCOPE): Promise<StrategySummary[]> {
    const strategies = offeredStrategies(this.demoStrategies);
    if (strategies.length === 0) return [];
    const bots = await this.listBots({ includeArchived: true, mode: scope });
    return strategies.map((strategy) => summarize(strategy, bots));
  }

  async getStrategy(id: string, scope: Scope = DEFAULT_SCOPE): Promise<StrategySummary> {
    const strategy = getOfferedStrategy(id, this.demoStrategies);
    if (!strategy) throw notFound("Strategy");
    const bots = await this.listBots({ includeArchived: true, mode: scope });
    return summarize(strategy, bots);
  }

  /* ---------------------------------------------------------------- bots */

  /** Bots of both modes (each carries its `mode`); `mode` narrows to one scope. */
  async listBots(q: { includeArchived?: boolean; ids?: string[]; mode?: Scope } = {}): Promise<Bot[]> {
    const conds: SQL[] = [];
    if (q.mode) conds.push(isScopeBot(this.db, q.mode));
    if (!q.includeArchived) conds.push(eq(s.bots.archived, false));
    if (q.ids) conds.push(inArray(s.bots.id, q.ids));
    const source = alias(s.bots, "promoted_source");
    const rows = await this.db
      .select({ bot: s.bots, sourceName: source.name })
      .from(s.bots)
      .leftJoin(source, eq(source.id, s.bots.promotedFrom))
      .where(conds.length > 0 ? and(...conds) : undefined)
      .orderBy(asc(s.bots.createdAt));
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.bot.id);
    const [derived, live] = await Promise.all([this.botDerived(ids), readLiveBots(this.ctx.redis, ids)]);
    const now = new Date();
    return rows.map(({ bot: r, sourceName }) => {
      const promotedFrom = r.promotedFrom && sourceName !== null ? { id: r.promotedFrom, name: sourceName } : undefined;
      const bot = toBot(r, derived.get(r.id) ?? emptyDerived(), now, promotedFrom);
      const l = live.get(r.id);
      if (l) bot.metrics = l.metrics;
      return bot;
    });
  }

  async getBot(id: string): Promise<Bot> {
    if (!UUID_RE.test(id)) throw notFound("Bot");
    const [b] = await this.listBots({ includeArchived: true, ids: [id] });
    if (!b) throw notFound("Bot");
    return b;
  }

  async assertBot(id: string): Promise<void> {
    if (!UUID_RE.test(id)) throw notFound("Bot");
    const rows = await this.db.select({ id: s.bots.id }).from(s.bots).where(eq(s.bots.id, id)).limit(1);
    if (rows.length === 0) throw notFound("Bot");
  }

  /** The ones of `ids` in `scope`, in the given order (the others read as unknown). */
  private async scopeBotSubset(ids: string[], scope: Scope): Promise<string[]> {
    const valid = ids.filter((id) => UUID_RE.test(id));
    if (valid.length === 0) return [];
    const rows = await this.db
      .select({ id: s.bots.id })
      .from(s.bots)
      .where(and(inArray(s.bots.id, valid), isScopeBot(this.db, scope)));
    const inScope = new Set(rows.map((r) => r.id));
    return valid.filter((id) => inScope.has(id));
  }

  async isBotNameAvailable(name: string, excludeId?: string): Promise<boolean> {
    const conds: SQL[] = [sql`lower(${s.bots.name}) = lower(${name.trim()})`];
    if (excludeId && UUID_RE.test(excludeId)) conds.push(ne(s.bots.id, excludeId));
    const rows = await this.db
      .select({ id: s.bots.id })
      .from(s.bots)
      .where(and(...conds))
      .limit(1);
    return rows.length === 0;
  }

  /** Inputs of `computeMetrics` that are not bot columns, for many bots at once. */
  private async botDerived(ids: string[]): Promise<Map<string, BotDerived>> {
    const out = new Map<string, BotDerived>();
    for (const id of ids) out.set(id, emptyDerived());
    const tz = await this.timezone();
    const midnight = startOfLocalDay(new Date(), tz);
    const [positions, orders, bases] = await Promise.all([
      this.db
        .select({
          botId: s.positions.botId,
          marketId: s.positions.marketId,
          outcome: s.positions.outcome,
          sharesMicros: s.positions.sharesMicros,
          costBasisMicros: s.positions.costBasisMicros,
        })
        .from(s.positions)
        .where(and(inArray(s.positions.botId, ids), eq(s.positions.status, "open"))),
      this.db
        .select({
          botId: s.orders.botId,
          side: s.orders.side,
          type: s.orders.type,
          priceMicros: s.orders.priceMicros,
          sizeMicros: s.orders.sizeMicros,
          filledMicros: s.orders.filledMicros,
          amountMicros: s.orders.amountMicros,
        })
        .from(s.orders)
        .where(and(inArray(s.orders.botId, ids), inArray(s.orders.status, [...OPEN_ORDER_STATUSES]))),
      this.db.execute<{ bot_id: string; pnl: bigint }>(sql`
        select distinct on (bot_id) bot_id, (equity_micros - capital_micros)::int8 as pnl
        from equity_points
        where bot_id = any(${sql.raw("array[")}${sql.join(
          ids.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}${sql.raw("]")}) and ts <= ${midnight.toISOString()}::timestamptz
        order by bot_id, ts desc`),
    ]);
    const marketIds = [...new Set(positions.map((x) => x.marketId))];
    const markets =
      marketIds.length > 0
        ? await this.db
            .select({ id: s.markets.id, lastPrices: s.markets.lastPrices, status: s.markets.status })
            .from(s.markets)
            .where(inArray(s.markets.id, marketIds))
        : [];
    const marketMap = new Map(markets.map((m) => [m.id, m]));
    for (const pos of positions) {
      const d = out.get(pos.botId) as BotDerived;
      d.openPositions.push(pos);
      const m = marketMap.get(pos.marketId);
      if (m) d.markets.set(m.id, m);
    }
    for (const o of orders) {
      const d = out.get(o.botId) as BotDerived;
      d.reserved += reservedOf(o);
      d.openOrders++;
    }
    for (const b of bases) {
      const d = out.get(b.bot_id);
      if (d) d.pnlDayBase = BigInt(b.pnl);
    }
    return out;
  }

  async positions(botId: string, status?: PositionStatus): Promise<Position[]> {
    await this.assertBot(botId);
    const conds: SQL[] = [eq(s.positions.botId, botId)];
    if (status) conds.push(eq(s.positions.status, status));
    const rows = await this.db
      .select()
      .from(s.positions)
      .where(and(...conds))
      .orderBy(desc(s.positions.openedAt), desc(s.positions.id))
      .limit(1000);
    const marketIds = [...new Set(rows.map((r) => r.marketId))];
    const markets =
      marketIds.length > 0
        ? await this.db
            .select({ id: s.markets.id, lastPrices: s.markets.lastPrices })
            .from(s.markets)
            .where(inArray(s.markets.id, marketIds))
        : [];
    const byId = new Map(markets.map((m) => [m.id, m]));
    const open = rows.filter((r) => r.status === "open");
    const live = await readLivePrices(
      this.ctx.redis,
      open.map((r) => r.tokenId),
    );
    return rows.map((r) => toPosition(r, byId.get(r.marketId), live.get(r.tokenId)));
  }

  async orders(
    botId: string,
    q: {
      scope: "open" | "history";
      statuses?: OrderStatus[] | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ): Promise<Page<Order>> {
    await this.assertBot(botId);
    const limit = clampLimit(q.limit);
    const t = s.orders;
    const conds: SQL[] = [eq(t.botId, botId)];
    const open: string[] = [...OPEN_ORDER_STATUSES];
    if (q.scope === "open") conds.push(inArray(t.status, open));
    else conds.push(sql`${t.status} not in ${open}`);
    if (q.statuses && q.statuses.length > 0) {
      // `open` also covers the internal in-flight states (shown as open).
      const expanded = q.statuses.flatMap((st) =>
        st === "open" ? ["open", "pending_submit", "unknown", "reconciling"] : [st],
      );
      conds.push(inArray(t.status, expanded));
    }
    if (q.cursor) conds.push(afterCursor(t.createdAt, t.id, decodeCursor(q.cursor)));
    const rows = await this.db
      .select({ row: t, key: tsKey(t.createdAt) })
      .from(t)
      .where(and(...conds))
      .orderBy(desc(t.createdAt), desc(t.id))
      .limit(limit + 1);
    return toPage(
      rows,
      limit,
      (r) => ({ ts: r.key, id: r.row.id }),
      (r) => toOrder(r.row),
    );
  }

  async trades(
    botId: string,
    q: TradeFilters & { cursor?: string | undefined; limit?: number | undefined },
  ): Promise<TradesPage> {
    await this.assertBot(botId);
    const limit = clampLimit(q.limit);
    const [rows, summary] = await Promise.all([
      this.tradeRows(botId, q, limit + 1, q.cursor ? decodeCursor(q.cursor) : undefined),
      this.tradeSummary(botId, q),
    ]);
    return {
      ...toPage(
        rows,
        limit,
        (r) => ({ ts: r.key, id: r.row.id }),
        (r) => toTrade(r.row),
      ),
      summary,
    };
  }

  private tradeConds(botId: string, f: TradeFilters): SQL[] {
    const t = s.trades;
    const conds: SQL[] = [eq(t.botId, botId)];
    const start = f.period ? periodStart(f.period) : null;
    if (start) conds.push(gte(t.ts, start));
    if (f.kind === "fill") conds.push(eq(t.kind, "fill"));
    else if (f.kind === "settlement") conds.push(ne(t.kind, "fill"));
    return conds;
  }

  /**
   * Totals over every trade of the query (not just the page): `volume` counts fills only (a resolution
   * or redeem payout is not traded volume); fees and realized PnL include every kind.
   */
  private async tradeSummary(botId: string, f: TradeFilters): Promise<TradesSummary> {
    const t = s.trades;
    const [r] = await this.db
      .select({
        count: sql<number>`count(*)::int`,
        volume: sql<bigint>`coalesce(sum(${t.amountMicros}) filter (where ${t.kind} = 'fill'), 0)::int8`,
        fees: sql<bigint>`coalesce(sum(${t.feeMicros}), 0)::int8`,
        realizedPnl: sql<bigint>`coalesce(sum(${t.realizedPnlMicros}), 0)::int8`,
      })
      .from(t)
      .where(and(...this.tradeConds(botId, f)));
    return {
      count: r?.count ?? 0,
      volume: toDec(r?.volume ?? 0n),
      fees: toDec(r?.fees ?? 0n),
      realizedPnl: toDec(r?.realizedPnl ?? 0n),
    };
  }

  private tradeRows(botId: string, f: TradeFilters, limit: number, cursor?: Cursor) {
    const t = s.trades;
    const conds = this.tradeConds(botId, f);
    if (cursor) conds.push(afterCursor(t.ts, t.id, cursor));
    return this.db
      .select({ row: t, key: tsKey(t.ts) })
      .from(t)
      .where(and(...conds))
      .orderBy(desc(t.ts), desc(t.id))
      .limit(limit);
  }

  async logs(botId: string, q: BotLogsQuery): Promise<Page<BotLog>> {
    await this.assertBot(botId);
    const limit = clampLimit(q.limit);
    const rows = await this.logRows(botId, q, limit + 1, q.cursor ? decodeCursor(q.cursor) : undefined);
    return toPage(
      rows,
      limit,
      (r) => ({ ts: r.key, id: r.row.id }),
      (r) => toBotLog(r.row),
    );
  }

  private logRows(botId: string, f: LogFilters, limit: number, cursor?: Cursor) {
    const t = p.botLogs;
    const conds: SQL[] = [eq(t.botId, botId)];
    if (f.levels && f.levels.length > 0) conds.push(inArray(t.level, [...f.levels]));
    if (f.categories && f.categories.length > 0) conds.push(inArray(t.category, [...f.categories]));
    // Same rule as `logMatchesSearch`: the message or the JSON text of `context`.
    if (f.search) {
      const like = likeEscape(f.search);
      conds.push(sql`(${t.message} ilike ${like} or coalesce(${t.context}::text, '') ilike ${like})`);
    }
    const start = f.period ? periodStart(f.period) : null;
    if (start) conds.push(gte(t.ts, start));
    if (cursor) conds.push(afterCursor(t.ts, t.id, cursor));
    return this.db
      .select({ row: t, key: tsKey(t.ts) })
      .from(t)
      .where(and(...conds))
      .orderBy(desc(t.ts), desc(t.id))
      .limit(limit);
  }

  /** Streams the trades of a bot matching `f` (newest first) in keyset batches, for the CSV export. */
  async *iterateTrades(botId: string, f: TradeFilters): AsyncGenerator<Trade[]> {
    await this.assertBot(botId);
    let cursor: Cursor | undefined;
    for (;;) {
      const rows = await this.tradeRows(botId, f, EXPORT_BATCH, cursor);
      if (rows.length === 0) return;
      yield rows.map((r) => toTrade(r.row));
      const last = rows.at(-1) as (typeof rows)[number];
      cursor = { ts: last.key, id: last.row.id };
      if (rows.length < EXPORT_BATCH) return;
    }
  }

  async *iterateLogs(botId: string, f: LogFilters): AsyncGenerator<BotLog[]> {
    await this.assertBot(botId);
    let cursor: Cursor | undefined;
    for (;;) {
      const rows = await this.logRows(botId, f, EXPORT_BATCH, cursor);
      if (rows.length === 0) return;
      yield rows.map((r) => toBotLog(r.row));
      const last = rows.at(-1) as (typeof rows)[number];
      cursor = { ts: last.key, id: last.row.id };
      if (rows.length < EXPORT_BATCH) return;
    }
  }

  async ledger(botId: string): Promise<BudgetLedgerEntry[]> {
    await this.assertBot(botId);
    const rows = await this.db
      .select()
      .from(s.budgetLedger)
      .where(eq(s.budgetLedger.botId, botId))
      .orderBy(asc(s.budgetLedger.ts), asc(s.budgetLedger.id));
    return rows.map(toLedgerEntry);
  }

  async equity(botId: string, period: Period): Promise<EquityPoint[]> {
    await this.assertBot(botId);
    const now = new Date();
    const sr = (await this.series([botId], period, now)).get(botId);
    if (!sr) return [];
    const start = periodStart(period, now);
    // The base point opens the period at its start (PnL at the start = the last point ≤ start).
    const pts = sr.base && start ? [{ ...sr.base, ts: start }, ...sr.points] : sr.points;
    return pts.map((pt) => toEquityPoint({ botId, ts: pt.ts, equityMicros: pt.equity, capitalMicros: pt.capital }));
  }

  /**
   * Bucketed equity series (last point per bucket, `PERIOD_BUCKET`, plus every ledger point) with the running peak
   * capital, plus the last point before the period start. Only the period's rows are scanned: the peak carries over
   * from the base point.
   */
  async series(
    botIds: string[],
    period: Period,
    now: Date = new Date(),
  ): Promise<Map<string, { base: SeriesPoint | null; points: SeriesPoint[] }>> {
    const out = new Map<string, { base: SeriesPoint | null; points: SeriesPoint[] }>();
    const ids = botIds.filter((id) => UUID_RE.test(id));
    for (const id of ids) out.set(id, { base: null, points: [] });
    if (ids.length === 0) return out;
    const start = periodStart(period, now);
    const startSql = start ? sql`${start.toISOString()}::timestamptz` : sql`'-infinity'::timestamptz`;
    const bucket = PERIOD_BUCKET[period];
    type Row = { bot_id: string; ts: string; equity: bigint; capital: bigint; peak: bigint };
    const [points, bases] = await Promise.all([
      this.db.execute<Row>(sql`
        select bot_id, ts, equity, capital, peak from (
          -- The bucket is computed once: two bound copies of the interval are different expressions to Postgres,
          -- which then rejects the query.
          select bot_id, ts, equity, capital, peak, row_number() over (partition by bot_id, bucket order by ts desc) as rn from (
            select bot_id, ts, date_bin(${bucket}::interval, ts, '2000-01-01'::timestamptz) as bucket,
              equity_micros as equity, capital_micros as capital,
              max(capital_micros) over (partition by bot_id order by ts) as peak
            from equity_points
            where bot_id = any(${idArray(ids)}) and ts >= ${startSql}
          ) b
        ) x
        -- The last point of each bucket, and every ledger point: top-up / withdraw markers sit on points.
        where x.rn = 1 or exists (select 1 from budget_ledger l where l.bot_id = x.bot_id and l.ts = x.ts)
        order by bot_id, x.ts`),
      start ? this.bases(ids, start) : Promise.resolve(new Map<string, SeriesPoint>()),
    ]);
    for (const [id, base] of bases) {
      const e = out.get(id);
      if (e) e.base = base;
    }
    for (const r of points) {
      const e = out.get(r.bot_id);
      if (!e) continue;
      const peak = BigInt(r.peak);
      e.points.push({
        ts: pgTimestamp(r.ts),
        equity: BigInt(r.equity),
        capital: BigInt(r.capital),
        peak: e.base && e.base.peak > peak ? e.base.peak : peak,
      });
    }
    return out;
  }

  /** The last point of each bot before `start`, with the peak capital of everything before it. */
  private async bases(botIds: string[], start: Date): Promise<Map<string, SeriesPoint>> {
    const out = new Map<string, SeriesPoint>();
    const ids = botIds.filter((id) => UUID_RE.test(id));
    if (ids.length === 0) return out;
    type Row = { bot_id: string; ts: string; equity: bigint; capital: bigint; peak: bigint };
    const rows = await this.db.execute<Row>(sql`
      select l.bot_id, l.ts, l.equity_micros as equity, l.capital_micros as capital, m.peak
      from (
        select distinct on (bot_id) bot_id, ts, equity_micros, capital_micros from equity_points
        where bot_id = any(${idArray(ids)}) and ts < ${start.toISOString()}::timestamptz
        order by bot_id, ts desc
      ) l
      join (
        select bot_id, max(capital_micros) as peak from equity_points
        where bot_id = any(${idArray(ids)}) and ts < ${start.toISOString()}::timestamptz
        group by bot_id
      ) m on m.bot_id = l.bot_id`);
    for (const r of rows)
      out.set(r.bot_id, {
        ts: pgTimestamp(r.ts),
        equity: BigInt(r.equity),
        capital: BigInt(r.capital),
        peak: BigInt(r.peak),
      });
    return out;
  }

  /* ---------------------------------------------------------------- bot groups */

  /** Every group (or the one `id`) with its member bots, in natural name order. */
  async groups(id?: string): Promise<BotGroup[]> {
    const g = s.botGroups;
    const m = s.botGroupMembers;
    const rows = await this.db
      .select({ id: g.id, name: g.name, createdAt: g.createdAt, botId: m.botId })
      .from(g)
      .leftJoin(m, eq(m.groupId, g.id))
      .where(id ? eq(g.id, id) : undefined)
      .orderBy(asc(m.createdAt), asc(m.botId));
    const out = new Map<string, BotGroup>();
    for (const r of rows) {
      let group = out.get(r.id);
      if (!group) out.set(r.id, (group = { id: r.id, name: r.name, botIds: [], createdAt: r.createdAt.toISOString() }));
      if (r.botId) group.botIds.push(r.botId);
    }
    return sortGroups([...out.values()]);
  }

  /* ---------------------------------------------------------------- overview & leaderboard */

  async overviewEquity(
    period: Period,
    scope: Scope = DEFAULT_SCOPE,
    group?: GroupParam,
  ): Promise<AggregatedEquityPoint[]> {
    const bots = await this.db
      .select({ id: s.bots.id })
      .from(s.bots)
      .where(and(eq(s.bots.archived, false), isScopeBot(this.db, scope), isGroupBot(this.db, group)));
    if (bots.length === 0) return [];
    const now = new Date();
    return aggregateEquity(
      await this.series(
        bots.map((b) => b.id),
        period,
        now,
      ),
      PERIOD_BUCKET_MS[period],
      periodStart(period, now),
      now,
    );
  }

  /** Items of the bots of `scope` (and `group`); each carries that `mode`. */
  async activity(q: {
    limit?: number | undefined;
    cursor?: string | undefined;
    scope?: Scope | undefined;
    group?: GroupParam | undefined;
  }): Promise<Page<ActivityItem>> {
    const limit = clampLimit(q.limit);
    const scope = q.scope ?? DEFAULT_SCOPE;
    const t = p.activity;
    const rows = await this.db
      .select({ row: t, key: tsKey(t.ts) })
      .from(t)
      .where(
        and(
          inArray(t.botId, scopeBotIds(this.db, scope, q.group)),
          q.cursor ? afterCursor(t.ts, t.id, decodeCursor(q.cursor)) : undefined,
        ),
      )
      .orderBy(desc(t.ts), desc(t.id))
      .limit(limit + 1);
    return toPage(
      rows,
      limit,
      (r) => ({ ts: r.key, id: r.row.id }),
      (r) => toActivity(r.row, scope),
    );
  }

  async markers(q: { period: Period; botIds?: string[] | undefined; scope?: Scope | undefined }): Promise<BotMarker[]> {
    const t = p.botLogs;
    const conds: SQL[] = [
      sql`${t.event} is not null`,
      inArray(t.botId, scopeBotIds(this.db, q.scope ?? DEFAULT_SCOPE)),
    ];
    const start = periodStart(q.period);
    if (start) conds.push(gte(t.ts, start));
    if (q.botIds) {
      const ids = q.botIds.filter((id) => UUID_RE.test(id));
      if (ids.length === 0) return [];
      conds.push(inArray(t.botId, ids));
    }
    const rows = await this.db
      .select({ id: t.id, botId: t.botId, ts: t.ts, event: t.event, context: t.context })
      .from(t)
      .where(and(...conds))
      .orderBy(asc(t.ts), asc(t.id))
      .limit(5000);
    return rows.map((r) => {
      const m: BotMarker = { id: r.id, botId: r.botId, ts: r.ts.toISOString(), kind: r.event as BotMarker["kind"] };
      const reason = r.context?.["reason"];
      if (reason === "manual" || reason === "stop_loss" || reason === "kill_switch") m.reason = reason;
      const amount = r.context?.["amount"];
      if (typeof amount === "string" && tryParseDec(amount) !== null) m.amount = toDec(parseDec(amount));
      return m;
    });
  }

  async periodMetrics(period: Period, scope: Scope = DEFAULT_SCOPE): Promise<PeriodMetrics[]> {
    const bots = await this.listBots({ includeArchived: true, mode: scope });
    if (bots.length === 0) return [];
    // All time: the engine's lifetime drawdown, tracked on every mark, not on stored points.
    if (period === "all")
      return bots.map((b) => ({
        botId: b.id,
        pnl: b.metrics.totalPnl,
        roi: toDec(ratio(parseDec(b.metrics.totalPnl), parseDec(b.metrics.peakCapital))),
        maxDrawdownUsd: b.metrics.maxDrawdownUsd,
        maxDrawdownPct: b.metrics.maxDrawdownPct,
      }));
    const start = periodStart(period) as Date;
    const ids = bots.map((b) => b.id);
    const bases = await this.bases(ids, start);
    const scans = await this.drawdownScans(ids, start, bases);
    return bots.map((b) =>
      periodMetrics(
        {
          botId: b.id,
          totalPnl: parseDec(b.metrics.totalPnl),
          peakCapital: parseDec(b.metrics.peakCapital),
          equity: parseDec(b.metrics.equity),
          capital: parseDec(b.metrics.capital),
        },
        bases.get(b.id) ?? null,
        scans.get(b.id) ?? null,
      ),
    );
  }

  /**
   * Drawdown over every stored point of the period (not the bucketed chart series), one row per bot: the running
   * pnl top and peak capital start from the base point; the % is taken at the trough of the first largest USD fall.
   */
  private async drawdownScans(
    ids: string[],
    start: Date,
    bases: Map<string, SeriesPoint>,
  ): Promise<Map<string, DrawdownScan>> {
    const out = new Map<string, DrawdownScan>();
    const valid = ids.filter((id) => UUID_RE.test(id));
    if (valid.length === 0) return out;
    const baseRows = [...bases.entries()].filter(([id]) => valid.includes(id));
    // Base pnl and peak per bot; `greatest` ignores the nulls of bots without a base.
    const baseCte = baseRows.length
      ? sql`select * from (values ${sql.join(
          baseRows.map(
            ([id, b]) => sql`(${id}::uuid, ${String(b.equity - b.capital)}::bigint, ${String(b.peak)}::bigint)`,
          ),
          sql`, `,
        )}) v(bot_id, pnl, peak)`
      : sql`select null::uuid as bot_id, null::bigint as pnl, null::bigint as peak where false`;
    type Row = { bot_id: string; top: string; dd_usd: string; peak: string };
    const rows = await this.db.execute<Row>(sql`
      with b as (${baseCte}),
      r as (
        select e.bot_id, e.ts, e.equity_micros - e.capital_micros as pnl,
          greatest(max(e.capital_micros) over w, b.peak) as peak,
          greatest(max(e.equity_micros - e.capital_micros) over w, b.pnl) as top
        from equity_points e left join b on b.bot_id = e.bot_id
        where e.bot_id = any(${idArray(valid)}) and e.ts >= ${start.toISOString()}::timestamptz
        window w as (partition by e.bot_id order by e.ts rows between unbounded preceding and current row)
      )
      select distinct on (bot_id) bot_id,
        max(top) over (partition by bot_id) as top,
        top - pnl as dd_usd, peak
      from r
      order by bot_id, top - pnl desc, ts`);
    for (const r of rows) {
      out.set(r.bot_id, { top: BigInt(r.top), ddUsd: BigInt(r.dd_usd), ddPeak: BigInt(r.peak) });
    }
    return out;
  }

  /** Ids outside `scope` are skipped. */
  async roiSeries(botIds: string[], period: Period, scope: Scope = DEFAULT_SCOPE): Promise<Record<string, RoiPoint[]>> {
    const now = new Date();
    const series = await this.series(await this.scopeBotSubset(botIds, scope), period, now);
    const out: Record<string, RoiPoint[]> = {};
    const start = periodStart(period, now);
    for (const [id, sr] of series) {
      const base = period === "all" ? null : sr.base;
      // A bot with a base opens the period at ROI 0.
      out[id] = [...(base && start ? [{ ts: start.toISOString(), roi: "0" }] : []), ...roiSeries(base, sr.points)];
    }
    return out;
  }

  /* ---------------------------------------------------------------- notifications */

  /** Alerts of both modes: a paper alert is shown like a live one. */
  async notifications(): Promise<Notification[]> {
    const rows = await this.db
      .select()
      .from(s.notifications)
      .orderBy(desc(s.notifications.ts), desc(s.notifications.id))
      .limit(NOTIFICATIONS_LIMIT);
    return rows.map(toNotification);
  }
}

/** `array[$1::uuid, …]` of validated ids (the only raw fragments are the literal brackets). */
function idArray(ids: string[]): SQL {
  return sql`array[${sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]`;
}

type PaperState = Pick<SystemState, "paperEnabled" | "takerDelayMs" | "takerDelaySource">;

/**
 * The paper venue fields of `SystemState` (DEC-047) from the JSON the engine publishes under `KEYS.enginePaper`:
 * `{ paperEnabled: boolean, takerDelayMs?: int >= 0, takerDelaySource?: "config" | "calibrated" }`. Absent or
 * unreadable: `paperEnabled: false` and no taker fields (an engine that does not write it has no paper venue).
 */
export function paperState(raw: string | null): PaperState {
  let v: unknown;
  try {
    v = raw ? JSON.parse(raw) : undefined;
  } catch {
    v = undefined;
  }
  if (typeof v !== "object" || v === null) return { paperEnabled: false };
  const o = v as Record<string, unknown>;
  const out: PaperState = { paperEnabled: o["paperEnabled"] === true };
  const ms = o["takerDelayMs"];
  const source = o["takerDelaySource"];
  if (typeof ms === "number" && Number.isInteger(ms) && ms >= 0 && (source === "config" || source === "calibrated")) {
    out.takerDelayMs = ms;
    out.takerDelaySource = source;
  }
  return out;
}

function emptyDerived(): BotDerived {
  return { openPositions: [], markets: new Map(), reserved: 0n, openOrders: 0, pnlDayBase: null };
}

/** Raw `timestamptz` text from postgres.js (drizzle keeps them as strings) → `Date`. */
export function pgTimestamp(v: string | Date): Date {
  if (v instanceof Date) return v;
  const norm = v.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00");
  const d = new Date(norm);
  if (Number.isNaN(d.getTime())) throw new Error(`Unparseable timestamp ${v}`);
  return d;
}

function summarize(strategy: StrategySummary["strategy"], bots: Bot[]): StrategySummary {
  const mine = bots.filter((b) => b.strategyId === strategy.id);
  let pnl = 0n;
  let peak = 0n;
  for (const b of mine) {
    pnl += parseDec(b.metrics.totalPnl);
    peak += parseDec(b.metrics.peakCapital);
  }
  return {
    strategy,
    activeBots: mine.filter((b) => !b.archived && ACTIVE_BOT_STATUSES.includes(b.status)).length,
    totalBots: mine.length,
    totalPnl: toDec(pnl),
    // Weighted ROI: Σ PnL / Σ peak_capital.
    roi: toDec(ratio(pnl, peak)),
  };
}
