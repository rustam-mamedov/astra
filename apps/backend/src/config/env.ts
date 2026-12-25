/**
 * Process configuration: env validated by zod at start; an invalid env stops the process.
 *
 * Secrets can come from docker secrets: for every secret `X` the loader also accepts `X_FILE` (path to a
 * file whose trimmed content is the value). Some secrets have a default file (`/run/secrets/...`), used
 * when neither `X` nor `X_FILE` is set and the file exists.
 *
 * Each process gets only the keys it needs: the api never loads the master key, migrate knows only
 * the database.
 */
import { z } from "zod";
import { DEC_RE } from "@astra/shared";
import { isAllowedUrl } from "../common/url.js";

const bool = (def: boolean) =>
  z
    .enum(["true", "false", "1", "0"])
    .default(def ? "true" : "false")
    .transform((v) => v === "true" || v === "1");

const int = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  z.coerce.number().int().min(min).max(max).default(def);

/** A venue endpoint: TLS, or plain only on loopback (`common/url.ts`). */
const venueUrl = (secure: string[], insecure: string[]) =>
  z
    .string()
    .trim()
    .refine(
      (v) => isAllowedUrl(v, secure, insecure),
      `Must be a ${secure.join(" / ")} URL (${insecure.join(" / ")} only on loopback)`,
    );

const url = (protocols: string[]) =>
  z
    .string()
    .trim()
    .refine(
      (v) => {
        try {
          return protocols.includes(new URL(v).protocol);
        } catch {
          return false;
        }
      },
      `Must be a ${protocols.join(" / ")} URL`,
    );

/** 32 bytes, base64 (AES-256 key). */
const key32 = z
  .string()
  .trim()
  .refine(
    (v) => /^[A-Za-z0-9+/]+={0,2}$/.test(v) && Buffer.from(v, "base64").length === 32,
    "Must be 32 bytes, base64",
  );

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

/* ---------------------------------------------------------------- shared by every process */

export const baseSchema = z.object({
  NODE_ENV: z.enum(["production", "development", "test"]).default("production"),
  LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
  /** `postgres://user[:password]@host:port/db`; the password may come separately (`DATABASE_PASSWORD[_FILE]`). */
  DATABASE_URL: url(["postgres:", "postgresql:"]),
  DATABASE_PASSWORD: z.string().min(1).optional(),
  DATABASE_POOL_MAX: int(10, 1, 100),
  /** `redis://[:password@]host:port[/db]`; the password may come separately (`REDIS_PASSWORD[_FILE]`). */
  REDIS_URL: url(["redis:", "rediss:"]),
  REDIS_PASSWORD: z.string().min(1).optional(),
});

/** `off`: the demo strategies are hidden from the catalog and can't back a new bot (`DEMO_STRATEGY_IDS`). */
const demoStrategies = z.enum(["on", "off"]).default("on");

/* ---------------------------------------------------------------- api */

export const apiSchema = baseSchema.extend({
  API_HOST: z.string().default("0.0.0.0"),
  API_PORT: int(3000, 1, 65535),
  ADMIN_USERNAME: z.string().trim().min(1),
  /** argon2id hash; normally from `ADMIN_PASSWORD_HASH_FILE` (docker secret). */
  ADMIN_PASSWORD_HASH: z.string().trim().startsWith("$argon2id$", "Must be an argon2id hash"),
  SESSION_TTL_DAYS: int(30, 1, 365),
  /** `Secure` flag of the session cookie; defaults to on in production. */
  SESSION_COOKIE_SECURE: z.enum(["true", "false"]).optional(),
  COMMAND_TRANSIT_KEY: key32,
  /** Origin of the SPA (`https://astra.example.com`): cookie, CSP and the socket.io `Origin` check. */
  PUBLIC_ORIGIN: url(["http:", "https:"]).transform((v) => new URL(v).origin),
  /**
   * Fastify `trustProxy`: `false` (default), or a comma-separated list of IPs / CIDRs of the reverse proxy
   * (the Caddy docker network). `X-Forwarded-For` is honoured only from these addresses.
   */
  TRUST_PROXY: z
    .string()
    .default("false")
    .transform((v, ctx) => {
      const s = v.trim();
      if (s === "" || s === "false") return false as const;
      if (s === "true") {
        ctx.addIssue({ code: "custom", message: "TRUST_PROXY=true trusts any client; list the proxy IPs / CIDRs" });
        return z.NEVER;
      }
      return s
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
    }),
  LOG_RETENTION_DEBUG_DAYS: int(7, 1, 3650),
  LOG_RETENTION_DAYS: int(180, 1, 3650),
  /** Default deadline of an engine command. */
  COMMAND_TIMEOUT_MS: int(15_000, 100, 120_000),
  DEMO_STRATEGIES: demoStrategies,
});

/* ---------------------------------------------------------------- engine */

export const engineSchema = baseSchema
  .extend({
    COMMAND_TRANSIT_KEY: key32,
    DEMO_STRATEGIES: demoStrategies,
    /** Master key of the stored account secrets. Without it live accounts can be neither added nor opened. */
    ASTRA_MASTER_KEY: key32.optional(),
    /** Previous master keys during a rotation (comma-separated, read-only; `scripts/rotate-master-key.ts`). */
    ASTRA_MASTER_KEY_PREVIOUS: z
      .string()
      .default("")
      .transform((v) =>
        v
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
      )
      .pipe(z.array(key32)),
    /** `live` sends real orders, so it is never a default. */
    VENUE_MODE: z.enum(["live", "sim"]).default("sim"),
    SIM_DATA: z.string().default("live"),
    SIM_INITIAL_CASH: z.string().regex(DEC_RE, "Must be a decimal string").default("1000"),
    /** Probability 0–1 of a simulated exchange failure (not money). */
    SIM_FAIL_RATE: z.coerce.number().min(0).max(1).default(0),
    /** Replay speed multiplier of `SIM_DATA=replay:<file>` (bench only; 1 = real time). */
    SIM_REPLAY_SPEED: z.coerce.number().positive().max(1000).default(1),
    /** Replay loops the file when it ends (demo / bench). */
    SIM_REPLAY_LOOP: bool(false),
    POLYMARKET_CLOB_URL: venueUrl(["https:"], ["http:"]).default("https://clob.polymarket.com"),
    POLYMARKET_GAMMA_URL: venueUrl(["https:"], ["http:"]).default("https://gamma-api.polymarket.com"),
    POLYMARKET_DATA_URL: venueUrl(["https:"], ["http:"]).default("https://data-api.polymarket.com"),
    POLYMARKET_RELAYER_URL: venueUrl(["https:"], ["http:"]).default("https://relayer-v2.polymarket.com"),
    POLYMARKET_WS_MARKET_URL: venueUrl(["wss:"], ["ws:"]).default(
      "wss://ws-subscriptions-clob.polymarket.com/ws/market",
    ),
    POLYMARKET_WS_USER_URL: venueUrl(["wss:"], ["ws:"]).default("wss://ws-subscriptions-clob.polymarket.com/ws/user"),
    POLYBOLT_URL: venueUrl(["wss:"], ["ws:"]).default("wss://ws-live-v2.polymarket.com/ws"),
    BINANCE_WS_URL: venueUrl(["wss:"], ["ws:"]).default("wss://stream.binance.com:9443/ws"),
    POLYGON_RPC_URLS: z
      .string()
      .default("")
      .transform((v) =>
        v
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
      )
      .pipe(z.array(venueUrl(["https:", "wss:"], ["http:", "ws:"]))),
    ASTRA_CLOB_KEY_NONCE: int(1, 0),
    HEARTBEAT_ENABLED: bool(true),
    EXECUTION_WORKERS: z.union([z.literal("auto"), z.coerce.number().int().min(1).max(64)]).default("auto"),
    EXECUTION_MODE: z.enum(["workers", "inline"]).default("workers"),
    /** An execution thread stays hot this long after a request; 0 = sleeps between orders, auto = 2000 on ≥ 8 cores, else 0 (DEC-030). */
    EXECUTION_SPIN_MS: z.union([z.literal("auto"), z.coerce.number().int().min(0).max(600_000)]).default("auto"),
    /** CLOB sockets per execution thread (h2 multiplexes, so this matters on HTTP/1.1 only). */
    EXECUTION_CONNECTIONS: int(4, 1, 64),
    STALE_FEED_MS: int(3000, 100),
    WS_MAX_ASSETS_PER_CONN: int(200, 1),
    ORDER_QUEUE_TIMEOUT_MS: int(500, 1),
    FILL_BOOKING_TIMEOUT_MS: int(10_000, 1),
    UNKNOWN_ORDER_WINDOW_MS: int(30_000, 1),
    PENDING_ATTRIBUTION_MS: int(10_000, 1),
    JOURNAL_DIR: z.string().default("/var/lib/astra/journal"),
    ROLLOVER_PREFETCH_SEC: int(120, 0),
    CLOSE_SLIPPAGE_TICKS: int(5, 0),
    CLOSE_MAX_ATTEMPTS: int(5, 1),
    ACCOUNT_SYNC_INTERVAL_MS: int(15_000, 1000),
    RECONCILE_INTERVAL_MS: int(60_000, 1000),
    BUILDER_CODE: z
      .string()
      .regex(/^(0x[0-9a-fA-F]{64})?$/, "Must be bytes32 hex")
      .default(""),
    METRICS_HOST: z.string().default("0.0.0.0"),
    METRICS_PORT: int(9464, 0, 65535),
    /** Paper trading (DEC-047): the paper venue runs and paper accounts open; off → paper accounts stay in `error`. */
    PAPER_ENABLED: bool(false),
    /** Loopback origin of the paper venue (engine container only). */
    PAPER_VENUE_HOST: z.string().default("127.0.0.1"),
    /** 0 = any free port (tests); the first bind is reused by restarts. */
    PAPER_VENUE_PORT: int(7391, 0, 65535),
    /** Paper latency model: `off` answers at once. */
    PAPER_LATENCY: z.enum(["model", "off"]).default("model"),
    /** Hold of marketable paper orders on `itode` markets (ms) until the engine has calibrated it. */
    TAKER_DELAY_ITODE_MS: int(150, 0, 5_000),
  })
  .superRefine((c, ctx) => {
    if (c.VENUE_MODE === "live" && c.POLYGON_RPC_URLS.length < 2) {
      ctx.addIssue({
        code: "custom",
        path: ["POLYGON_RPC_URLS"],
        message: "At least 2 RPC providers are required in live mode",
      });
    }
  });

/* ---------------------------------------------------------------- migrate */

export const migrateSchema = baseSchema;

/** `scripts/rotate-master-key.ts`: the new master key and the ones it replaces. */
export const rotateSchema = baseSchema.extend({
  ASTRA_MASTER_KEY: key32,
  ASTRA_MASTER_KEY_PREVIOUS: engineSchema.shape.ASTRA_MASTER_KEY_PREVIOUS,
});

/** Maintenance scripts run with the engine stopped (`replay-deadletter`, `retry-redeem`). */
export const maintenanceSchema = baseSchema.extend({
  JOURNAL_DIR: engineSchema.shape.JOURNAL_DIR,
});

export type BaseConfig = z.output<typeof baseSchema>;
export type ApiConfig = z.output<typeof apiSchema>;
export type EngineConfig = z.output<typeof engineSchema>;
export type MigrateConfig = z.output<typeof migrateSchema>;
export type RotateConfig = z.output<typeof rotateSchema>;
export type MaintenanceConfig = z.output<typeof maintenanceSchema>;

/**
 * Secrets that may be given as `X_FILE`, with an optional default docker-secret path. The default file
 * is read only when it exists (so a missing optional secret stays missing and zod reports it if required).
 */
export const SECRET_KEYS: Record<string, string | undefined> = {
  DATABASE_URL: undefined,
  DATABASE_PASSWORD: "/run/secrets/astra_postgres_password",
  REDIS_URL: undefined,
  REDIS_PASSWORD: "/run/secrets/astra_redis_password",
  ADMIN_PASSWORD_HASH: "/run/secrets/astra_admin_password_hash",
  COMMAND_TRANSIT_KEY: "/run/secrets/astra_command_transit_key",
  ASTRA_MASTER_KEY: "/run/secrets/astra_master_key",
  ASTRA_MASTER_KEY_PREVIOUS: undefined,
};
