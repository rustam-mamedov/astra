import { ApiError, type ApiErrorCode } from "@astra/shared";
import type { Redis } from "ioredis";
import type { TransitCipher } from "../crypto/transit.js";
import { newId } from "../common/ids.js";
import {
  COMMAND_DEADLINES_MS,
  COMMAND_SCHEMAS,
  SECRET_COMMANDS,
  type CommandPayload,
  type CommandType,
} from "./commands.js";
import { isProgress, type ReplyMessage, type WireCommand } from "./envelope.js";
import { commandFingerprint } from "./fingerprint.js";
import { readHeartbeat } from "./heartbeat.js";
import { KEYS } from "./keys.js";

export interface SendOptions {
  /** Command id; the client `Idempotency-Key` for money mutations. Generated when absent. */
  id?: string;
  deadlineMs?: number;
  onProgress?: (progress: unknown) => void;
}

interface Pending {
  type: CommandType;
  fingerprint: string;
  promise: Promise<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  timer: NodeJS.Timeout;
  progress: Set<(p: unknown) => void>;
}

/** Extra wait on top of the command deadline before the api gives up with `TIMEOUT`. */
export const REPLY_MARGIN_MS = 2_000;
const STREAM_MAXLEN = 100_000;

/**
 * Api side of the bus: `XADD` to `astra:cmd`, replies on `astra:reply:<instanceId>`.
 * - a pending map with a timeout per command;
 * - concurrent sends with the same id (same `Idempotency-Key`) join one pending request; the same id
 *   with a different type or payload is `IDEMPOTENCY_CONFLICT`;
 * - no engine heartbeat → `ENGINE_UNAVAILABLE` without enqueueing.
 */
export class CommandClient {
  readonly instanceId = newId();
  readonly replyTo = KEYS.replyChannel(this.instanceId);
  private readonly pending = new Map<string, Pending>();
  private started = false;

  constructor(
    private readonly redis: Redis,
    private readonly sub: Redis,
    private readonly cipher: TransitCipher,
    private readonly defaultDeadlineMs: number,
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    this.sub.on("message", (channel: string, message: string) => {
      if (channel === this.replyTo) this.onMessage(message);
    });
    await this.sub.subscribe(this.replyTo);
    this.started = true;
  }

  async stop(): Promise<void> {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new ApiError("ENGINE_UNAVAILABLE", "The api is shutting down"));
    }
    this.pending.clear();
    if (this.started) await this.sub.unsubscribe(this.replyTo).catch(() => {});
  }

  get inFlight(): number {
    return this.pending.size;
  }

  send<T extends CommandType>(type: T, payload: CommandPayload<T>, opts: SendOptions = {}): Promise<unknown> {
    const parsed = COMMAND_SCHEMAS[type].safeParse(payload);
    if (!parsed.success) {
      return Promise.reject(new ApiError("VALIDATION", "Invalid command payload", { issues: parsed.error.issues }));
    }
    const id = opts.id ?? newId();
    const fingerprint = commandFingerprint(this.cipher, type, parsed.data);
    const existing = this.pending.get(id);
    if (existing) {
      if (existing.type !== type || existing.fingerprint !== fingerprint) {
        return Promise.reject(
          new ApiError("IDEMPOTENCY_CONFLICT", "This request key was already used for a different action"),
        );
      }
      if (opts.onProgress) existing.progress.add(opts.onProgress);
      return existing.promise;
    }

    let resolve!: (v: unknown) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const deadlineMs = opts.deadlineMs ?? COMMAND_DEADLINES_MS[type] ?? this.defaultDeadlineMs;
    const timer = setTimeout(() => {
      this.settle(id, () =>
        reject(new ApiError("TIMEOUT", "The engine did not respond in time. Check the result before retrying.")),
      );
    }, deadlineMs + REPLY_MARGIN_MS);
    timer.unref();
    const entry: Pending = { type, fingerprint, promise, resolve, reject, timer, progress: new Set() };
    if (opts.onProgress) entry.progress.add(opts.onProgress);
    this.pending.set(id, entry);

    void this.enqueue(id, type, parsed.data, deadlineMs).catch((err: unknown) => {
      this.settle(id, () =>
        reject(err instanceof ApiError ? err : new ApiError("ENGINE_UNAVAILABLE", "Trading engine is unavailable")),
      );
    });
    return promise;
  }

  private async enqueue(id: string, type: CommandType, payload: unknown, deadlineMs: number): Promise<void> {
    const hb = await readHeartbeat(this.redis);
    if (!hb) throw new ApiError("ENGINE_UNAVAILABLE", "Trading engine is unavailable. Try again in a moment.");
    const wire: WireCommand = { id, type, replyTo: this.replyTo, issuedAt: Date.now(), deadlineMs };
    if (SECRET_COMMANDS.has(type)) wire.payloadEnc = this.cipher.encrypt(JSON.stringify(payload), `${id}|${type}`);
    else wire.payload = payload;
    await this.redis.xadd(KEYS.cmdStream, "MAXLEN", "~", STREAM_MAXLEN, "*", "cmd", JSON.stringify(wire));
  }

  private onMessage(raw: string): void {
    let msg: ReplyMessage;
    try {
      msg = JSON.parse(raw) as ReplyMessage;
    } catch {
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    if (isProgress(msg)) {
      for (const fn of p.progress) {
        try {
          fn(msg.progress);
        } catch {
          // a listener must not break the reply path
        }
      }
      return;
    }
    this.settle(msg.id, () => {
      if (msg.ok) p.resolve(msg.result);
      else {
        const code: ApiErrorCode = msg.error?.code ?? "INTERNAL";
        p.reject(new ApiError(code, msg.error?.message ?? "Command failed", msg.error?.details));
      }
    });
  }

  private settle(id: string, fn: () => void): void {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    fn();
  }
}
