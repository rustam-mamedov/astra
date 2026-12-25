import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { hash } from "argon2";
import { Redis } from "ioredis";
import { pino } from "pino";
import { io, type Socket } from "socket.io-client";
import { inject } from "vitest";
import { closeApiContext, createApiApp, createApiContext } from "../../src/api/app.js";
import type { ApiContext } from "../../src/api/context.js";
import { loadApiConfig, loadEngineConfig, type Env } from "../../src/config/load.js";

export const ORIGIN = "http://localhost:5173";
export const USERNAME = "admin";
/** Generated per run; never written anywhere. */
export const PASSWORD = randomBytes(18).toString("base64url");
const TRANSIT_KEY = randomBytes(32).toString("base64");
export const silentLog = pino({ level: "silent" });

let passwordHash: Promise<string> | undefined;

function baseEnv(): Env {
  return {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    DATABASE_URL: inject("databaseUrl"),
    DATABASE_POOL_MAX: "4",
    REDIS_URL: inject("redisUrl"),
    COMMAND_TRANSIT_KEY: TRANSIT_KEY,
  };
}

async function apiConfig(over: Env = {}) {
  passwordHash ??= hash(PASSWORD, { type: 2, memoryCost: 19_456, timeCost: 2, parallelism: 1 });
  return loadApiConfig({
    ...baseEnv(),
    ADMIN_USERNAME: USERNAME,
    ADMIN_PASSWORD_HASH: await passwordHash,
    PUBLIC_ORIGIN: ORIGIN,
    COMMAND_TIMEOUT_MS: "3000",
    ...over,
  });
}

export function engineConfig(over: Env = {}) {
  return loadEngineConfig({ ...baseEnv(), VENUE_MODE: "sim", METRICS_HOST: "127.0.0.1", METRICS_PORT: "0", ...over });
}

export function redisClient(): Redis {
  return new Redis(inject("redisUrl"), { maxRetriesPerRequest: 2 });
}

export interface TestApi {
  ctx: ApiContext;
  app: NestFastifyApplication;
  base: string;
  close(): Promise<void>;
}

/** Api on an ephemeral port (jobs off unless asked). */
export async function startApi(opts: { jobs?: boolean } = {}): Promise<TestApi> {
  const ctx = await createApiContext(await apiConfig(), silentLog);
  const app = await createApiApp(ctx, { jobs: opts.jobs ?? false });
  await app.listen(0, "127.0.0.1");
  const { port } = app.getHttpServer().address() as AddressInfo;
  return {
    ctx,
    app,
    base: `http://127.0.0.1:${port}`,
    async close() {
      await app.close();
      await closeApiContext(ctx);
    },
  };
}

export interface Res {
  status: number;
  body: unknown;
  headers: Headers;
}

export async function call(
  api: TestApi,
  method: string,
  path: string,
  opts: { cookie?: string; body?: unknown; headers?: Record<string, string>; csrf?: boolean } = {},
): Promise<Res> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.csrf !== false && method !== "GET") headers["x-astra-client"] = "web";
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(api.base + path, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await r.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    // not JSON
  }
  return { status: r.status, body, headers: r.headers };
}

/** Logs in and returns the `astra_sid=<token>` cookie pair. */
export async function login(api: TestApi, ip?: string): Promise<string> {
  const r = await fetch(`${api.base}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-astra-client": "web", ...(ip ? { "x-forwarded-for": ip } : {}) },
    body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
  });
  if (r.status !== 200) throw new Error(`login failed: ${r.status}`);
  const setCookie = r.headers.get("set-cookie") ?? "";
  return setCookie.split(";")[0] as string;
}

export function connectSocket(api: TestApi, opts: { cookie?: string; origin?: string } = {}): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = io(`${api.base}/rt`, {
      path: "/socket.io",
      transports: ["websocket"],
      reconnection: false,
      forceNew: true,
      extraHeaders: { origin: opts.origin ?? ORIGIN, ...(opts.cookie ? { cookie: opts.cookie } : {}) },
    });
    s.once("connect", () => resolve(s));
    s.once("connect_error", (err) => {
      s.close();
      reject(err);
    });
  });
}
