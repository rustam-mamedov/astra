import { Module, type DynamicModule } from "@nestjs/common";
import type { Logger } from "pino";
import { createRegistry } from "../observability/metrics.js";
import type { EngineConfig } from "../config/env.js";
import { EngineKernel } from "./kernel.js";

const ENGINE_CONFIG = Symbol("ENGINE_CONFIG");
const ENGINE_LOGGER = Symbol("ENGINE_LOGGER");
const ENGINE_FATAL = Symbol("ENGINE_FATAL");

/**
 * Nest is used in the engine for wiring and lifecycle only: the hot path is plain classes.
 */
@Module({})
export class EngineModule {
  static forRoot(config: EngineConfig, log: Logger, onFatal: (reason: string) => void): DynamicModule {
    return {
      module: EngineModule,
      providers: [
        { provide: ENGINE_CONFIG, useValue: config },
        { provide: ENGINE_LOGGER, useValue: log },
        { provide: ENGINE_FATAL, useValue: onFatal },
        {
          provide: EngineKernel,
          inject: [ENGINE_CONFIG, ENGINE_LOGGER, ENGINE_FATAL],
          useFactory: (c: EngineConfig, l: Logger, f: (reason: string) => void) =>
            new EngineKernel(c, l, createRegistry("engine"), f),
        },
      ],
    };
  }
}
