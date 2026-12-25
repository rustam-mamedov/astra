import type { ApiErrorCode } from "@astra/shared";
import type { CommandPayload, CommandType } from "./commands.js";

/** Command envelope on the `astra:cmd` stream. */
export interface EngineCommand<T extends CommandType = CommandType> {
  /** uuid v7; for money mutations it is the client `Idempotency-Key`. */
  id: string;
  type: T;
  payload: CommandPayload<T>;
  /** `astra:reply:<apiInstanceId>`. */
  replyTo: string;
  issuedAt: number;
  deadlineMs: number;
}

/** What is actually written to the stream: secret-bearing payloads are transit-encrypted. */
export interface WireCommand {
  id: string;
  type: string;
  payload?: unknown;
  /** base64 AES-GCM blob of the JSON payload (AAD = `id|type`). */
  payloadEnc?: string;
  replyTo: string;
  issuedAt: number;
  deadlineMs: number;
}

export interface EngineReplyError {
  code: ApiErrorCode;
  message: string;
  details?: unknown;
}
export interface EngineReply {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: EngineReplyError;
}
/** Progress of a streaming command (test connection). */
export interface EngineProgress {
  id: string;
  progress: unknown;
}
export type ReplyMessage = EngineReply | EngineProgress;

export const isProgress = (m: ReplyMessage): m is EngineProgress => "progress" in m && !("ok" in m);

/** `{ channel, seq, event }` on `astra:evt`. */
export interface BusEvent {
  channel: string;
  seq: { epoch: string; n: number };
  event: { type: string } & Record<string, unknown>;
}

/** Events that are periodic snapshots: they do not advance `n` and may be coalesced / dropped. */
export const SNAPSHOT_EVENT_TYPES: ReadonlySet<string> = new Set(["metrics", "markets"]);
