import { API_PREFIX, HEALTH_ROUTES } from "@astra/shared";
import fastifyCookie from "@fastify/cookie";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { LogController, type FastifyError, type FastifyReply, type FastifyRequest } from "fastify";
import type { Logger } from "pino";
import { CommandClient } from "../bus/command-client.js";
import { createRedis, quitAll } from "../bus/redis.js";
import { fromFrameworkError, toErrorResponse } from "../common/errors.js";
import type { ApiConfig } from "../config/env.js";
import { TransitCipher } from "../crypto/transit.js";
import { createDb } from "../db/client.js";
import { createRegistry } from "../observability/metrics.js";
import { NestPinoLogger } from "../observability/nest-logger.js";
import { ApiModule, type ApiModuleOptions } from "./api.module.js";
import { ApiContext } from "./context.js";
import { RealtimeService } from "./realtime/realtime.service.js";

export const BODY_LIMIT_BYTES = 100 * 1024;

/** Connections of the api process (Postgres, Redis ×2, command client, metrics registry). */
export async function createApiContext(config: ApiConfig, log: Logger): Promise<ApiContext> {
  const dbh = createDb({ ...config, applicationName: "astra-api" });
  const redis = createRedis(config, "api");
  const sub = createRedis(config, "api-sub", { maxRetriesPerRequest: null });
  redis.on("error", (err) => log.warn({ err: err.message }, "redis error"));
  sub.on("error", (err) => log.warn({ err: err.message }, "redis (sub) error"));
  const commands = new CommandClient(
    redis,
    sub,
    new TransitCipher(config.COMMAND_TRANSIT_KEY),
    config.COMMAND_TIMEOUT_MS,
  );
  await commands.start();
  return new ApiContext(config, log, dbh, redis, sub, commands, createRegistry("api"));
}

export async function closeApiContext(ctx: ApiContext): Promise<void> {
  await ctx.commands.stop().catch(() => {});
  await quitAll(ctx.sub, ctx.redis);
  await ctx.dbh.close().catch(() => {});
}

/**
 * Builds the HTTP + realtime app (not listening yet). Routes live under `/api/v1`; `/healthz`, `/readyz`
 * and `/metrics` stay at the root.
 */
export async function createApiApp(ctx: ApiContext, opts: ApiModuleOptions = {}): Promise<NestFastifyApplication> {
  const { config, log } = ctx;
  const adapter = new FastifyAdapter({
    trustProxy: config.TRUST_PROXY,
    bodyLimit: BODY_LIMIT_BYTES,
    loggerInstance: log.child({ component: "http" }),
    logController: new LogController({
      disableRequestLogging: config.LOG_LEVEL !== "debug" && config.LOG_LEVEL !== "trace",
    }),
    // A URL the router cannot decode never reaches Nest and its error filter.
    frameworkErrors: (err: FastifyError, _req: FastifyRequest, reply: FastifyReply) => {
      const { status, body } = toErrorResponse(fromFrameworkError(err));
      void reply.status(status).send(body);
    },
  });
  const app = await NestFactory.create<NestFastifyApplication>(ApiModule.forRoot(ctx, opts), adapter, {
    logger: new NestPinoLogger(log),
    abortOnError: false,
    bodyParser: false,
  });

  const fastify = app.getHttpAdapter().getInstance();
  await fastify.register(fastifyCookie);
  // JSON only; an empty body counts as `{}` (body-less POSTs such as pause / sync).
  fastify.addContentTypeParser(
    "application/json",
    { parseAs: "string", bodyLimit: BODY_LIMIT_BYTES },
    (_req, body, done) => {
      const text = typeof body === "string" ? body : body.toString("utf8");
      if (text.trim() === "") return done(null, undefined);
      try {
        done(null, JSON.parse(text) as unknown);
      } catch {
        const err = new Error("Malformed JSON body") as Error & { statusCode: number; code: string };
        err.statusCode = 400;
        err.code = "FST_ERR_CTP_INVALID_JSON_BODY";
        done(err, undefined);
      }
    },
  );
  fastify.addHook("onSend", (_req, reply, payload, done) => {
    if (!reply.hasHeader("cache-control")) reply.header("cache-control", "no-store");
    done(null, payload);
  });

  app.useSecurityHeaders({
    // The api only serves JSON; the SPA's own CSP is set by Caddy.
    contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    xFrameOptions: { action: "deny" },
    strictTransportSecurity: config.PUBLIC_ORIGIN.startsWith("https:"),
  });
  app.setGlobalPrefix(API_PREFIX.slice(1), {
    exclude: [HEALTH_ROUTES.live.slice(1), HEALTH_ROUTES.ready.slice(1), "metrics"],
  });
  app.enableShutdownHooks([]);
  await app.init();
  await app.get(RealtimeService).attach(app.getHttpServer());
  return app;
}
