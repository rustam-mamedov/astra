import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Registry } from "prom-client";
import type { CommandClient } from "../bus/command-client.js";
import type { ApiConfig } from "../config/env.js";
import type { Db, DbHandle } from "../db/client.js";

/**
 * Process-wide dependencies of the api, created before Nest (so tests and `main.api.ts` control their
 * lifecycle) and provided to Nest as one value.
 */
export class ApiContext {
  constructor(
    readonly config: ApiConfig,
    readonly log: Logger,
    readonly dbh: DbHandle,
    /** Commands, sessions, rate limits, seq reads. */
    readonly redis: Redis,
    /** Subscriber connection: command replies and `astra:evt`. */
    readonly sub: Redis,
    readonly commands: CommandClient,
    readonly registry: Registry,
  ) {}

  get db(): Db {
    return this.dbh.db;
  }
}
