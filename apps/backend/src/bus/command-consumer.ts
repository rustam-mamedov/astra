import { ApiError } from "@astra/shared";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { withTimeout } from "../common/timeout.js";
import type { TransitCipher } from "../crypto/transit.js";
import {
  COMMAND_SCHEMAS,
  isCommandType,
  RISK_REDUCING_COMMANDS,
  RISK_REDUCING_LOOKUP_MS,
  SECRET_COMMANDS,
  UNJOURNALED_COMMANDS,
  type CommandType,
} from "./commands.js";
import type { EngineCommand, EngineReply, EngineReplyError, WireCommand } from "./envelope.js";
import { commandFingerprint } from "./fingerprint.js";
import { KEYS, REPLY_CACHE_TTL_MS } from "./keys.js";

export interface CommandContext {
  /** Streams progress to the caller (test connection). */
  progress(progress: unknown): void;
}
export type CommandHandler = (cmd: EngineCommand, ctx: CommandContext) => Promise<unknown>;

/** `rejected`: an `ApiError` thrown before any effect (re-run on retry); `failed`: a crash, effects unknown. */
export type CommandOutcome = "ok" | "rejected" | "failed";

export interface JournalEntry {
  type: string;
  fp: string;
  /** Null: the command started and never finished (the engine stopped mid-command). */
  outcome: CommandOutcome | null;
  reply: EngineReply | null;
}

/**
 * Durable idempotency store (`command_log`) behind the Redis reply cache: a repeat of an id is answered from it even
 * when the cache is lost or expired. `begin` runs synchronously right before the handler and puts the start row into
 * the command's persist group (the group id is the command id), so it commits with the effect.
 */
export interface CommandJournal {
  /** Throws when the store is unreachable. */
  lookup(id: string): Promise<JournalEntry | null>;
  begin(cmd: EngineCommand, fp: string): void;
  finish(id: string, reply: EngineReply, outcome: CommandOutcome): void;
}

const BLOCK_MS = 1_000;
const BATCH = 64;

/**
 * Engine side of the bus:
 * - consumer group `engine` on `astra:cmd`, consumer = engine instance id; recreated if Redis lost it;
 * - at start, claims the pending messages of previous instances (`XAUTOCLAIM`);
 * - expired commands are answered `TIMEOUT` without running; the deadline counts until the handler starts, so a slow
 *   store cannot start a command the caller has given up on;
 * - a repeated id with the same type and payload joins the in-flight run or returns the stored reply (the Redis cache
 *   for 10 min, then `command_log` via `CommandJournal`); with a different type or payload it is `IDEMPOTENCY_CONFLICT`;
 * - every processed message is `XACK`ed and `XDEL`eted (secrets must not linger).
 */
export class CommandConsumer {
  private readonly inFlight = new Map<
    string,
    { type: CommandType; fp: string; expired: boolean; promise: Promise<EngineReply> }
  >();
  private running = false;
  private loop: Promise<void> | undefined;
  private readonly active = new Set<Promise<unknown>>();
  /** Final replies Redis refused to cache, kept here for as long: a prompt retry must not run the command again. */
  private readonly uncached = new Map<string, CachedReply>();

  constructor(
    private readonly redis: Redis,
    /** Dedicated connection for the blocking `XREADGROUP`. */
    private readonly blocking: Redis,
    private readonly cipher: TransitCipher,
    private readonly consumerName: string,
    private readonly handler: CommandHandler,
    private readonly log: Logger,
    private readonly journal?: CommandJournal,
  ) {}

  async start(): Promise<void> {
    await this.ensureGroup();
    this.running = true;
    await this.claimAbandoned();
    this.loop = this.run();
  }

  private async ensureGroup(): Promise<void> {
    try {
      await this.redis.xgroup("CREATE", KEYS.cmdStream, KEYS.cmdGroup, "0", "MKSTREAM");
    } catch (err) {
      if (!String(err).includes("BUSYGROUP")) throw err;
    }
  }

  /**
   * Stops reading new commands and waits for in-flight handlers (up to `graceMs`). The read loop is awaited
   * first: a batch it returns after `stop()` is not dispatched (it stays pending and the next instance claims it),
   * so the set of active handlers is final when it is awaited.
   */
  async stop(graceMs = 3_000): Promise<void> {
    this.running = false;
    const deadline = Date.now() + graceMs;
    const within = (p: Promise<unknown>) =>
      Promise.race([p, new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now())).unref())]);
    await within(Promise.allSettled([this.loop]));
    await within(Promise.allSettled([...this.active]));
  }

  private async claimAbandoned(): Promise<void> {
    let cursor = "0-0";
    for (let i = 0; i < 100; i++) {
      const res = (await this.redis.xautoclaim(
        KEYS.cmdStream,
        KEYS.cmdGroup,
        this.consumerName,
        0,
        cursor,
        "COUNT",
        BATCH,
      )) as [string, [string, string[] | null][], string[]?];
      const [next, entries, deleted] = res;
      for (const [msgId, fields] of entries) if (this.running) this.dispatch(msgId, fields);
      // Entries deleted from the stream but still in the PEL: acknowledge to clean up.
      if (deleted && deleted.length > 0) await this.redis.xack(KEYS.cmdStream, KEYS.cmdGroup, ...deleted);
      if (next === "0-0") break;
      cursor = next;
    }
  }

  private async run(): Promise<void> {
    while (this.running) {
      try {
        const res = (await this.blocking.xreadgroup(
          "GROUP",
          KEYS.cmdGroup,
          this.consumerName,
          "COUNT",
          BATCH,
          "BLOCK",
          BLOCK_MS,
          "STREAMS",
          KEYS.cmdStream,
          ">",
        )) as [string, [string, string[] | null][]][] | null;
        if (!res) continue;
        // After `stop()` the batch is left pending (no XACK): the next instance claims it.
        if (!this.running) break;
        for (const [, entries] of res) {
          for (const [msgId, fields] of entries) this.dispatch(msgId, fields);
        }
      } catch (err) {
        if (!this.running) break;
        this.log.warn({ err }, "command stream read failed; retrying");
        // Redis restarted without its data: the lock and the heartbeat come back on renewal, the group does not. Read
        // it from the start of the stream, a command enqueued meanwhile must not be skipped.
        if (String(err).includes("NOGROUP")) {
          await this.ensureGroup().catch((e: unknown) => this.log.warn({ err: e }, "command group create failed"));
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  private dispatch(msgId: string, fields: string[] | null): void {
    const p = this.process(msgId, fields).catch((err: unknown) => {
      this.log.error({ err, msgId }, "command processing failed");
    });
    this.active.add(p);
    void p.finally(() => this.active.delete(p));
  }

  private async process(msgId: string, fields: string[] | null): Promise<void> {
    const raw = fields ? fieldValue(fields, "cmd") : undefined;
    let wire: WireCommand | undefined;
    try {
      wire = raw ? (JSON.parse(raw) as WireCommand) : undefined;
    } catch {
      wire = undefined;
    }
    try {
      if (!wire || typeof wire.id !== "string" || typeof wire.replyTo !== "string") {
        this.log.warn({ msgId }, "dropping malformed command");
        return;
      }
      const reply = await this.execute(wire);
      await this.redis.publish(wire.replyTo, JSON.stringify(reply));
    } finally {
      await this.redis.multi().xack(KEYS.cmdStream, KEYS.cmdGroup, msgId).xdel(KEYS.cmdStream, msgId).exec();
    }
  }

  /**
   * Runs a command at most once per id. The in-flight entry is registered synchronously, before any await, so a
   * second delivery of the same id (concurrent dispatch, `XAUTOCLAIM`) always joins it. A repeat with another type
   * or payload is `IDEMPOTENCY_CONFLICT`; the fingerprint is keyed (`TransitCipher.mac`) because secret
   * payloads are fingerprinted too.
   */
  private execute(wire: WireCommand): Promise<EngineReply> {
    const prepared = this.prepare(wire);
    if ("reply" in prepared) return Promise.resolve(prepared.reply);
    const { cmd, fp } = prepared;
    // The deadline is decided here, synchronously: an expired delivery never runs the handler, so a fresh retry of
    // the same key must not join it (it would inherit TIMEOUT) — it starts its own run instead.
    const expired = isExpired(cmd);
    const joined = this.inFlight.get(wire.id);
    if (joined && !(joined.expired && !expired)) {
      return joined.type === cmd.type && joined.fp === fp ? joined.promise : Promise.resolve(conflict(wire.id));
    }

    const promise = this.executeOnce(cmd, fp, expired);
    const entry = { type: cmd.type, fp, expired, promise };
    this.inFlight.set(wire.id, entry);
    const done = () => {
      if (this.inFlight.get(wire.id) === entry) this.inFlight.delete(wire.id);
    };
    promise.then(done, done);
    return promise;
  }

  private async executeOnce(cmd: EngineCommand, fp: string, expired: boolean): Promise<EngineReply> {
    let cached: CachedReply | undefined;
    try {
      cached = await this.cachedReply(cmd.id);
    } catch (err) {
      this.log.warn({ err: String(err), commandId: cmd.id }, "reply cache read failed");
      return fail(cmd.id, { code: "ENGINE_UNAVAILABLE", message: "The engine cannot reach Redis; try again" });
    }
    if (cached) return cached.type === cmd.type && cached.fp === fp ? cached.reply : conflict(cmd.id);
    const journaled = this.journal !== undefined && !UNJOURNALED_COMMANDS.has(cmd.type);
    if (journaled) {
      const prior = await this.prior(cmd, fp);
      if (prior) return prior;
    }
    if (expired || isExpired(cmd)) {
      return fail(cmd.id, { code: "TIMEOUT", message: "The command expired before the engine could process it" });
    }
    if (journaled) this.journal?.begin(cmd, fp);
    const { reply, outcome } = await this.runHandler(cmd);
    if (journaled) this.journal?.finish(cmd.id, reply, outcome);
    if (outcome !== "rejected") await this.cacheReply(cmd.id, { type: cmd.type, fp, reply });
    return reply;
  }

  private async cachedReply(id: string): Promise<CachedReply | undefined> {
    const raw = await this.redis.get(KEYS.replyCache(id));
    return raw ? (JSON.parse(raw) as CachedReply) : this.uncached.get(id);
  }

  /** The effect is applied: a failing cache write must not turn the reply into a `TIMEOUT` for the caller. */
  private async cacheReply(id: string, entry: CachedReply): Promise<void> {
    try {
      await this.redis.set(KEYS.replyCache(id), JSON.stringify(entry), "PX", REPLY_CACHE_TTL_MS);
    } catch (err) {
      this.log.warn({ err: String(err), commandId: id }, "reply cache write failed");
      this.uncached.set(id, entry);
      setTimeout(() => this.uncached.delete(id), REPLY_CACHE_TTL_MS).unref();
    }
  }

  /**
   * The stored reply of an earlier run of `cmd.id` (`undefined`: none, or a rejection to re-evaluate). A run the
   * engine never finished has unknown effects: it is answered `INTERNAL` and recorded as `failed`, never re-run.
   */
  private async prior(cmd: EngineCommand, fp: string): Promise<EngineReply | undefined> {
    const reducing = RISK_REDUCING_COMMANDS.has(cmd.type);
    let entry: JournalEntry | null;
    try {
      const lookup = (this.journal as CommandJournal).lookup(cmd.id);
      entry = await (reducing ? withTimeout(lookup, RISK_REDUCING_LOOKUP_MS) : lookup);
    } catch (err) {
      if (reducing) {
        this.log.warn({ err: String(err), commandId: cmd.id, type: cmd.type }, "running without the command log");
        return undefined;
      }
      this.log.warn({ err: String(err), commandId: cmd.id }, "command log lookup failed");
      return fail(cmd.id, { code: "ENGINE_UNAVAILABLE", message: "The engine cannot read its command log; try again" });
    }
    // A rejection applied nothing: the retry (possibly corrected) runs like a new command.
    if (!entry || entry.outcome === "rejected") return undefined;
    if (entry.type !== cmd.type || entry.fp !== fp) return conflict(cmd.id);
    if (entry.outcome !== null && entry.reply) return entry.reply;
    this.log.warn(
      { commandId: cmd.id, type: cmd.type },
      "command was interrupted by an engine restart; outcome unknown",
    );
    const reply = fail(cmd.id, {
      code: "INTERNAL",
      message: "The engine restarted while running this command; check the result before trying again",
    });
    this.journal?.finish(cmd.id, reply, "failed");
    return reply;
  }

  /** Decrypts and validates the payload (synchronous: nothing may await before the in-flight registration). */
  private prepare(wire: WireCommand): { cmd: EngineCommand; fp: string } | { reply: EngineReply } {
    if (!isCommandType(wire.type)) {
      return { reply: fail(wire.id, { code: "VALIDATION", message: `Unknown command type ${wire.type}` }) };
    }
    const type: CommandType = wire.type;
    let payload: unknown = wire.payload;
    if (SECRET_COMMANDS.has(type)) {
      if (typeof wire.payloadEnc !== "string")
        return { reply: fail(wire.id, { code: "VALIDATION", message: "Missing payload" }) };
      try {
        payload = JSON.parse(this.cipher.decrypt(wire.payloadEnc, `${wire.id}|${type}`));
      } catch {
        return { reply: fail(wire.id, { code: "INTERNAL", message: "Cannot decrypt the command" }) };
      }
    }
    const parsed = COMMAND_SCHEMAS[type].safeParse(payload);
    if (!parsed.success) return { reply: fail(wire.id, { code: "VALIDATION", message: "Invalid command payload" }) };
    const cmd = {
      id: wire.id,
      type,
      payload: parsed.data,
      replyTo: wire.replyTo,
      issuedAt: wire.issuedAt,
      deadlineMs: wire.deadlineMs,
    } as EngineCommand;
    return { cmd, fp: commandFingerprint(this.cipher, type, parsed.data) };
  }

  /**
   * Handler contract: a rejection (`ApiError`) is thrown before any effect is applied, so it is not cached and a
   * retry with the same key re-evaluates (e.g. after the user fixed the amount or confirmed the kill switch).
   * Successes and crashes (effects unknown) are final: cached for `REPLY_CACHE_TTL_MS` and kept in the journal.
   */
  private async runHandler(cmd: EngineCommand): Promise<{ reply: EngineReply; outcome: CommandOutcome }> {
    const ctx: CommandContext = {
      progress: (progress) => {
        void this.redis.publish(cmd.replyTo, JSON.stringify({ id: cmd.id, progress })).catch(() => {});
      },
    };
    try {
      const result = await this.handler(cmd, ctx);
      return { reply: { id: cmd.id, ok: true, result }, outcome: "ok" };
    } catch (err) {
      if (err instanceof ApiError) {
        const error = {
          code: err.code,
          message: err.message,
          ...(err.details === undefined ? {} : { details: err.details }),
        };
        return { reply: fail(cmd.id, error), outcome: "rejected" };
      }
      this.log.error({ err, commandId: cmd.id, type: cmd.type }, "command handler crashed");
      return { reply: fail(cmd.id, { code: "INTERNAL", message: "Internal engine error" }), outcome: "failed" };
    }
  }
}

interface CachedReply {
  type: string;
  fp: string;
  reply: EngineReply;
}

const conflict = (id: string): EngineReply =>
  fail(id, { code: "IDEMPOTENCY_CONFLICT", message: "This request key was already used for a different action" });

const fail = (id: string, error: EngineReplyError): EngineReply => ({ id, ok: false, error });

const isExpired = (cmd: { issuedAt: number; deadlineMs: number }) => Date.now() > cmd.issuedAt + cmd.deadlineMs;

function fieldValue(fields: string[], name: string): string | undefined {
  for (let i = 0; i + 1 < fields.length; i += 2) if (fields[i] === name) return fields[i + 1];
  return undefined;
}
