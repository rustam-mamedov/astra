import { Controller, Get, Param, Query } from "@nestjs/common";
import type { Market, StrategySummary } from "@astra/shared";
import { z } from "zod";
import { csv, id, scope } from "../http/query.js";
import { zod } from "../http/zod.pipe.js";
import { ReadService } from "../read/read.service.js";

const MarketsQuery = z.object({ ids: csv(id, 1000).optional(), strategyId: id.optional() });
/** Strategy stats are over the bots of one scope, `live` by default. */
export const ScopeQuery = z.object({ scope }).strict();

@Controller("strategies")
export class StrategiesController {
  constructor(private readonly read: ReadService) {}

  @Get()
  list(@Query(zod(ScopeQuery)) q: z.infer<typeof ScopeQuery>): Promise<StrategySummary[]> {
    return this.read.listStrategies(q.scope);
  }

  @Get(":id")
  get(
    @Param("id") strategyId: string,
    @Query(zod(ScopeQuery)) q: z.infer<typeof ScopeQuery>,
  ): Promise<StrategySummary> {
    return this.read.getStrategy(strategyId, q.scope);
  }
}

@Controller("markets")
export class MarketsController {
  constructor(private readonly read: ReadService) {}

  @Get()
  list(@Query(zod(MarketsQuery)) q: z.infer<typeof MarketsQuery>): Promise<Market[]> {
    return this.read.listMarkets(q);
  }
}
