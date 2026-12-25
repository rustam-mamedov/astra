import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { loadOrExit } from "./config/fatal.js";
import { loadEngineConfig } from "./config/load.js";
import { EngineModule } from "./engine/engine.module.js";
import { EngineKernel } from "./engine/kernel.js";
import { createLogger, flushLogSync } from "./observability/logger.js";
import { NestPinoLogger } from "./observability/nest-logger.js";

const config = loadOrExit(() => loadEngineConfig(), "engine");
const log = createLogger(config.LOG_LEVEL, "engine", { async: true });

let exiting = false;
async function exit(code: number, reason: string): Promise<void> {
  if (exiting) return;
  exiting = true;
  log.info({ reason }, "stopping");
  const force = setTimeout(() => {
    log.error({ reason }, "shutdown timed out");
    flushLogSync(log);
    process.exit(code || 1);
  }, 15_000);
  force.unref();
  try {
    await kernel?.shutdown();
    await app?.close();
  } catch (err) {
    log.error({ err }, "shutdown failed");
    code ||= 1;
  }
  flushLogSync(log);
  process.exit(code);
}

let app: Awaited<ReturnType<typeof NestFactory.createApplicationContext>> | undefined;
let kernel: EngineKernel | undefined;

process.on("SIGTERM", () => void exit(0, "SIGTERM"));
process.on("SIGINT", () => void exit(0, "SIGINT"));
process.on("unhandledRejection", (err) => log.error({ err }, "unhandled rejection"));
// The engine's state may be inconsistent after an uncaught throw: log it synchronously, then the usual shutdown.
process.on("uncaughtException", (err) => {
  log.fatal({ err }, "uncaught exception");
  flushLogSync(log);
  void exit(1, "uncaught exception");
});

try {
  app = await NestFactory.createApplicationContext(
    EngineModule.forRoot(config, log, (reason) => void exit(1, reason)),
    { logger: new NestPinoLogger(log), abortOnError: false },
  );
  const k = app.get(EngineKernel);
  kernel = k;
  await k.start();
} catch (err) {
  log.fatal({ err }, "engine failed to start");
  await exit(1, "startup failure");
}
