import { Controller, Get, Header, Req, Res } from "@nestjs/common";
import { HEALTH_ROUTES } from "@astra/shared";
import { sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { readHeartbeat } from "../../bus/heartbeat.js";
import { withTimeout } from "../../common/timeout.js";
import { ApiContext } from "../context.js";
import { Public } from "../http/public.decorator.js";

const CHECK_TIMEOUT_MS = 2_000;

const within = <T>(p: Promise<T>): Promise<T> => withTimeout(p, CHECK_TIMEOUT_MS);

/**
 * Outside `/api/v1` (not proxied by Caddy):
 * - `/healthz` liveness (compose healthcheck);
 * - `/readyz` Postgres, Redis and a live engine heartbeat (503 when any fails; deploy gates on it);
 * - `/metrics` Prometheus, refused when the request came through the reverse proxy.
 */
@Public()
@Controller()
export class HealthController {
  constructor(private readonly ctx: ApiContext) {}

  @Get(HEALTH_ROUTES.live.slice(1))
  healthz(): { ok: true } {
    return { ok: true };
  }

  @Get(HEALTH_ROUTES.ready.slice(1))
  async readyz(@Res({ passthrough: true }) reply: FastifyReply) {
    const [pg, redis, hb] = await Promise.allSettled([
      within(this.ctx.db.execute(sql`select 1`)),
      within(this.ctx.redis.ping()),
      within(readHeartbeat(this.ctx.redis)),
    ]);
    const engine = hb.status === "fulfilled" && hb.value ? { ok: true, epoch: hb.value.epoch } : { ok: false };
    const checks = { postgres: pg.status === "fulfilled", redis: redis.status === "fulfilled", engine };
    const ok = checks.postgres && checks.redis && engine.ok;
    void reply.status(ok ? 200 : 503);
    return { ok, checks };
  }

  @Get("metrics")
  @Header("content-type", "text/plain; version=0.0.4; charset=utf-8")
  async metrics(
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<string | undefined> {
    if (req.headers["x-forwarded-for"] !== undefined || req.headers["forwarded"] !== undefined) {
      void reply.status(404).header("content-type", "application/json; charset=utf-8");
      return JSON.stringify({ error: { code: "NOT_FOUND", message: "Not found" } });
    }
    return this.ctx.registry.metrics();
  }
}
