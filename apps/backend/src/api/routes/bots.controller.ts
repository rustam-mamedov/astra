import { Readable } from "node:stream";
import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query, Req, Res } from "@nestjs/common";
import {
  CreateBotInputSchema,
  LogCategorySchema,
  LogLevelSchema,
  OrderStatusSchema,
  PositionStatusSchema,
  PositiveDec,
  TRADE_KIND_FILTERS,
  type Bot,
  type BotLog,
  type BudgetLedgerEntry,
  type EquityPoint,
  type Order,
  type Page,
  type Position,
  type TradesPage,
} from "@astra/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { BotSettingsInputSchema } from "../../bus/commands.js";
import { GROUP_JOIN_TTL_MS, KEYS } from "../../bus/keys.js";
import { ApiError, notFound, validation } from "../../common/errors.js";
import { withTimeout } from "../../common/timeout.js";
import { groupExists, joinGroup } from "../../db/groups.js";
import { ApiContext } from "../context.js";
import { CommandsService, resultId } from "../http/commands.service.js";
import { requireIdempotencyKey } from "../http/idempotency.js";
import { csv, cursor, flag, id, limit, name, period } from "../http/query.js";
import { zod } from "../http/zod.pipe.js";
import { ReadService } from "../read/read.service.js";
import { LOG_CSV_HEADER, TRADE_CSV_HEADER, exportFilename, logCsv, tradeCsv } from "./export.js";

const ListQuery = z.object({ includeArchived: flag.optional() });
const NameQuery = z.object({ name, excludeId: id.optional() });
// `groupId` is api-owned and stays out of the engine command (and out of its idempotency fingerprint).
const CreateBody = z.object({
  input: CreateBotInputSchema,
  start: z.boolean(),
  confirmKillSwitch: z.boolean().optional(),
  groupId: z.uuid().optional(),
});
const ConfirmBody = z.object({ confirmKillSwitch: z.boolean().optional() });
const StopBody = z.object({ mode: z.enum(["pause", "close"]) });
const RenameBody = z.object({ name: z.string().trim().min(1).max(48) });
const AmountBody = z.object({ amount: PositiveDec });
const ArchiveBody = z.object({ withdrawRemaining: z.boolean() });
const PositionsQuery = z.object({ status: PositionStatusSchema.optional() });
const OrdersQuery = z.object({
  scope: z.enum(["open", "history"]),
  statuses: csv(OrderStatusSchema).optional(),
  cursor: cursor.optional(),
  limit: limit.optional(),
});
const tradeKind = z.enum(TRADE_KIND_FILTERS);
const TradesQuery = z.object({
  cursor: cursor.optional(),
  limit: limit.optional(),
  period: period.optional(),
  kind: tradeKind.optional(),
});
const LogFilterShape = {
  levels: csv(LogLevelSchema).optional(),
  categories: csv(LogCategorySchema).optional(),
  search: z.string().trim().max(200).optional(),
  period: period.optional(),
};
const LogsQuery = z.object({ ...LogFilterShape, cursor: cursor.optional(), limit: limit.optional() });
const ExportQuery = z.object({ ...LogFilterShape, tradeKind: tradeKind.optional() });
const EquityQuery = z.object({ period });
/** How long a pause or stop waits for the bot's row after the engine has applied it. */
const READ_BACK_MS = 2_000;
const EXPORT_KINDS = ["trades.csv", "logs.json", "logs.csv"] as const;

const confirm = (b: z.infer<typeof ConfirmBody>) =>
  b.confirmKillSwitch === undefined ? {} : { confirmKillSwitch: b.confirmKillSwitch };

@Controller("bots")
export class BotsController {
  constructor(
    private readonly ctx: ApiContext,
    private readonly read: ReadService,
    private readonly commands: CommandsService,
  ) {}

  @Get()
  list(@Query(zod(ListQuery)) q: z.infer<typeof ListQuery>): Promise<Bot[]> {
    return this.read.listBots({ includeArchived: q.includeArchived ?? false });
  }

  @Get("name-available")
  isNameAvailable(@Query(zod(NameQuery)) q: z.infer<typeof NameQuery>): Promise<boolean> {
    return this.read.isBotNameAvailable(q.name, q.excludeId);
  }

  @Post()
  @HttpCode(200)
  async create(@Req() req: FastifyRequest, @Body(zod(CreateBody)) body: z.infer<typeof CreateBody>): Promise<Bot> {
    const key = requireIdempotencyKey(req);
    const { input, start, confirmKillSwitch, groupId } = body;
    if (groupId !== undefined && !(await groupExists(this.ctx.db, groupId)))
      throw validation("That group no longer exists");
    const res = await this.commands.send(
      "bot.create",
      confirmKillSwitch === undefined ? { input, start } : { input, start, confirmKillSwitch },
      { id: key },
    );
    const botId = resultId(res, "botId") ?? "";
    // Once per key, claimed before the join (`NX`): a late or concurrent retry (cached reply) must not put the bot back
    // into a group it was taken out of since. A join that fails after the claim leaves the bot in no group.
    if (groupId !== undefined && botId !== "") {
      const claimed = await this.ctx.redis.set(KEYS.groupJoin(key), botId, "PX", GROUP_JOIN_TTL_MS, "NX");
      if (claimed === "OK") {
        await joinGroup(this.ctx.db, botId, groupId);
        await this.commands.relay("system", { type: "groups" });
      }
    }
    return this.read.getBot(botId);
  }

  @Get(":id")
  get(@Param("id") botId: string): Promise<Bot> {
    return this.read.getBot(botId);
  }

  @Post(":id/start")
  @HttpCode(200)
  async start(@Param("id") botId: string, @Body(zod(ConfirmBody)) b: z.infer<typeof ConfirmBody>): Promise<Bot> {
    await this.read.assertBot(botId);
    await this.commands.send("bot.start", { botId, ...confirm(b) });
    return this.read.getBot(botId);
  }

  @Post(":id/pause")
  @HttpCode(200)
  async pause(@Param("id") botId: string): Promise<Bot> {
    await this.commands.send("bot.pause", { botId });
    return this.halted(botId);
  }

  @Post(":id/resume")
  @HttpCode(200)
  async resume(@Param("id") botId: string, @Body(zod(ConfirmBody)) b: z.infer<typeof ConfirmBody>): Promise<Bot> {
    await this.read.assertBot(botId);
    await this.commands.send("bot.resume", { botId, ...confirm(b) });
    return this.read.getBot(botId);
  }

  @Post(":id/stop")
  @HttpCode(200)
  async stop(@Param("id") botId: string, @Body(zod(StopBody)) b: z.infer<typeof StopBody>): Promise<Bot> {
    await this.commands.send("bot.stop", { botId, mode: b.mode });
    return this.halted(botId);
  }

  @Patch(":id")
  async rename(@Param("id") botId: string, @Body(zod(RenameBody)) b: z.infer<typeof RenameBody>): Promise<Bot> {
    await this.read.assertBot(botId);
    await this.commands.send("bot.rename", { botId, name: b.name });
    return this.read.getBot(botId);
  }

  @Put(":id/settings")
  async updateSettings(
    @Param("id") botId: string,
    @Body(zod(BotSettingsInputSchema)) input: z.infer<typeof BotSettingsInputSchema>,
  ): Promise<Bot> {
    await this.read.assertBot(botId);
    await this.commands.send("bot.updateSettings", { botId, input });
    return this.read.getBot(botId);
  }

  @Post(":id/top-up")
  @HttpCode(200)
  async topUp(
    @Req() req: FastifyRequest,
    @Param("id") botId: string,
    @Body(zod(AmountBody)) b: z.infer<typeof AmountBody>,
  ): Promise<Bot> {
    const key = requireIdempotencyKey(req);
    await this.read.assertBot(botId);
    await this.commands.send("bot.topUp", { botId, amount: b.amount }, { id: key });
    return this.read.getBot(botId);
  }

  @Post(":id/withdraw")
  @HttpCode(200)
  async withdraw(
    @Req() req: FastifyRequest,
    @Param("id") botId: string,
    @Body(zod(AmountBody)) b: z.infer<typeof AmountBody>,
  ): Promise<Bot> {
    const key = requireIdempotencyKey(req);
    await this.read.assertBot(botId);
    await this.commands.send("bot.withdraw", { botId, amount: b.amount }, { id: key });
    return this.read.getBot(botId);
  }

  @Post(":id/archive")
  @HttpCode(200)
  async archive(
    @Req() req: FastifyRequest,
    @Param("id") botId: string,
    @Body(zod(ArchiveBody)) b: z.infer<typeof ArchiveBody>,
  ): Promise<Bot> {
    const key = requireIdempotencyKey(req);
    await this.read.assertBot(botId);
    await this.commands.send("bot.archive", { botId, withdrawRemaining: b.withdrawRemaining }, { id: key });
    return this.read.getBot(botId);
  }

  @Post(":id/unarchive")
  @HttpCode(200)
  async unarchive(@Param("id") botId: string): Promise<Bot> {
    await this.read.assertBot(botId);
    await this.commands.send("bot.unarchive", { botId });
    return this.read.getBot(botId);
  }

  @Post(":id/positions/:positionId/close")
  @HttpCode(204)
  async closePosition(
    @Req() req: FastifyRequest,
    @Param("id") botId: string,
    @Param("positionId") positionId: string,
  ): Promise<void> {
    const key = requireIdempotencyKey(req);
    await this.read.assertBot(botId);
    await this.commands.send("bot.closePosition", { botId, positionId }, { id: key });
  }

  @Post(":id/orders/:orderId/cancel")
  @HttpCode(204)
  async cancelOrder(@Param("id") botId: string, @Param("orderId") orderId: string): Promise<void> {
    await this.commands.send("bot.cancelOrder", { botId, orderId });
  }

  @Get(":id/positions")
  positions(
    @Param("id") botId: string,
    @Query(zod(PositionsQuery)) q: z.infer<typeof PositionsQuery>,
  ): Promise<Position[]> {
    return this.read.positions(botId, q.status);
  }

  @Get(":id/orders")
  orders(@Param("id") botId: string, @Query(zod(OrdersQuery)) q: z.infer<typeof OrdersQuery>): Promise<Page<Order>> {
    return this.read.orders(botId, q);
  }

  @Get(":id/trades")
  trades(@Param("id") botId: string, @Query(zod(TradesQuery)) q: z.infer<typeof TradesQuery>): Promise<TradesPage> {
    return this.read.trades(botId, q);
  }

  @Get(":id/logs")
  logs(@Param("id") botId: string, @Query(zod(LogsQuery)) q: z.infer<typeof LogsQuery>): Promise<Page<BotLog>> {
    return this.read.logs(botId, stripUndefined(q));
  }

  @Get(":id/ledger")
  ledger(@Param("id") botId: string): Promise<BudgetLedgerEntry[]> {
    return this.read.ledger(botId);
  }

  @Get(":id/equity")
  equity(@Param("id") botId: string, @Query(zod(EquityQuery)) q: z.infer<typeof EquityQuery>): Promise<EquityPoint[]> {
    return this.read.equity(botId, q.period);
  }

  /** Server-side streamed export: keyset batches, never the whole table in memory. */
  @Get(":id/export/:kind")
  async export(
    @Res() reply: FastifyReply,
    @Param("id") botId: string,
    @Param("kind") kind: string,
    @Query(zod(ExportQuery)) q: z.infer<typeof ExportQuery>,
  ): Promise<void> {
    if (!(EXPORT_KINDS as readonly string[]).includes(kind)) throw notFound("Export");
    const bot = await this.read.getBot(botId);
    const { tradeKind: tk, ...filters } = q;
    const body =
      kind === "trades.csv"
        ? lines(TRADE_CSV_HEADER, this.read.iterateTrades(botId, { period: q.period, kind: tk }), (t) =>
            tradeCsv(t, bot.mode),
          )
        : kind === "logs.csv"
          ? lines(LOG_CSV_HEADER, this.read.iterateLogs(botId, filters), (l) => logCsv(l, bot.mode))
          : jsonArray(this.read.iterateLogs(botId, filters), (l) => ({ ...l, mode: bot.mode }));
    void reply
      .status(200)
      .header("content-type", kind.endsWith(".csv") ? "text/csv; charset=utf-8" : "application/json; charset=utf-8")
      .header("content-disposition", `attachment; filename="${exportFilename(bot.name, kind)}"`)
      .header("cache-control", "no-store")
      .send(Readable.from(body));
  }

  /** The bot after an applied pause or stop. These work without Postgres, so its outage must not look like a failure. */
  private halted(botId: string): Promise<Bot> {
    return withTimeout(this.read.getBot(botId), READ_BACK_MS).catch((err: unknown) => {
      if (err instanceof ApiError) throw err;
      this.ctx.log.warn({ err, botId }, "the bot is halted, but its row cannot be read");
      throw new ApiError(
        "TIMEOUT",
        "The bot is halted, but the database does not answer: its state cannot be shown yet",
      );
    });
  }
}

async function* lines<T>(header: string, batches: AsyncIterable<T[]>, fmt: (v: T) => string): AsyncGenerator<string> {
  yield header;
  for await (const batch of batches) yield batch.map(fmt).join("");
}

async function* jsonArray<T>(batches: AsyncIterable<T[]>, map: (v: T) => unknown): AsyncGenerator<string> {
  yield "[";
  let first = true;
  for await (const batch of batches) {
    for (const item of batch) {
      yield `${first ? "\n" : ",\n"}${JSON.stringify(map(item))}`;
      first = false;
    }
  }
  yield "\n]\n";
}

function stripUndefined<T extends object>(v: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
}
