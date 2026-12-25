import "reflect-metadata";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { closeApiContext, createApiApp, createApiContext } from "./api/app.js";
import type { ApiContext } from "./api/context.js";
import { loadOrExit } from "./config/fatal.js";
import { loadApiConfig } from "./config/load.js";
import { createLogger } from "./observability/logger.js";

const config = loadOrExit(() => loadApiConfig(), "api");
const log = createLogger(config.LOG_LEVEL, "api");

let ctx: ApiContext | undefined;
let app: NestFastifyApplication | undefined;
let exiting = false;

async function exit(code: number, reason: string): Promise<void> {
  if (exiting) return;
  exiting = true;
  log.info({ reason }, "stopping");
  const force = setTimeout(() => process.exit(code || 1), 10_000);
  force.unref();
  try {
    await app?.close();
    if (ctx) await closeApiContext(ctx);
  } catch (err) {
    log.error({ err }, "shutdown failed");
    code ||= 1;
  }
  log.flush?.();
  process.exit(code);
}

process.on("SIGTERM", () => void exit(0, "SIGTERM"));
process.on("SIGINT", () => void exit(0, "SIGINT"));
process.on("unhandledRejection", (err) => log.error({ err }, "unhandled rejection"));

try {
  ctx = await createApiContext(config, log);
  app = await createApiApp(ctx);
  await app.listen(config.API_PORT, config.API_HOST);
  log.info({ port: config.API_PORT, origin: config.PUBLIC_ORIGIN }, "api listening");
} catch (err) {
  log.fatal({ err }, "api failed to start");
  await exit(1, "startup failure");
}
