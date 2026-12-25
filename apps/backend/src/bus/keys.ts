/** Redis keys and channels. Everything is prefixed `astra:`. */
export const KEYS = {
  cmdStream: "astra:cmd",
  cmdGroup: "engine",
  replyChannel: (apiInstanceId: string) => `astra:reply:${apiInstanceId}`,
  /** Cached engine reply for a command id (10 min): a repeated command returns it instead of re-running. */
  replyCache: (commandId: string) => `astra:cmdreply:${commandId}`,
  evtChannel: "astra:evt",
  /** Hash `channel → n` of the current engine run. */
  seq: (epoch: string) => `astra:seq:${epoch}`,
  engineLock: "astra:engine:lock",
  engineReady: "astra:engine:ready",
  session: (tokenHash: string) => `astra:sess:${tokenHash}`,
  loginRate: (ip: string) => `astra:rl:login:${ip}`,
  jobLock: (name: string) => `astra:job:${name}`,
  verification: (id: string) => `astra:verif:${id}`,
  liveBot: (botId: string) => `astra:live:bot:${botId}`,
  liveAccount: (accountId: string) => `astra:live:account:${accountId}`,
  livePrices: "astra:live:prices",
  /** Unattributed positions of an account, computed by the engine reconciliation. */
  unattributed: (accountId: string) => `astra:unattributed:${accountId}`,
  /** `{ paperEnabled, takerDelayMs?, takerDelaySource? }` for `GET /system/state`; absent = paper trading is off. */
  enginePaper: "astra:engine:paper",
  /** `POST /bots` with this idempotency key already put its bot into the requested group. */
  groupJoin: (commandId: string) => `astra:grpjoin:${commandId}`,
} as const;

export const REPLY_CACHE_TTL_MS = 10 * 60_000;
export const LOCK_TTL_MS = 10_000;
/** Outlives any retry of a create (the reply cache is 10 min; the command log keeps longer). */
export const GROUP_JOIN_TTL_MS = 7 * 24 * 3_600_000;
export const LOCK_RENEW_MS = 3_000;
export const LOCK_ACQUIRE_TIMEOUT_MS = 15_000;
export const HEARTBEAT_INTERVAL_MS = 2_000;
export const HEARTBEAT_TTL_MS = 6_000;
/** Seq hashes outlive an engine run long enough for any client to notice the epoch change. */
export const SEQ_TTL_SEC = 7 * 86_400;
