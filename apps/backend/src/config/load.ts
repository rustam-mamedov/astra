import { existsSync, readFileSync } from "node:fs";
import type { z } from "zod";
import {
  SECRET_KEYS,
  apiSchema,
  engineSchema,
  maintenanceSchema,
  migrateSchema,
  rotateSchema,
  type ApiConfig,
  type EngineConfig,
  type MaintenanceConfig,
  type MigrateConfig,
  type RotateConfig,
} from "./env.js";

export type Env = Record<string, string | undefined>;

export class ConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid configuration:\n  ${issues.join("\n  ")}`);
    this.name = "ConfigError";
  }
}

/**
 * Resolves `X_FILE` / default docker-secret files into `X`. Only the keys the schema knows are resolved,
 * so a process never reads a secret it does not need (the api never touches the master key file).
 */
export function resolveSecrets(env: Env, keys: readonly string[], fileExists = existsSync, readFile = readText): Env {
  const out: Env = { ...env };
  const issues: string[] = [];
  for (const key of keys) {
    if (!(key in SECRET_KEYS)) continue;
    const direct = env[key];
    const filePath = env[`${key}_FILE`];
    if (direct !== undefined && direct !== "" && filePath) {
      issues.push(`${key}: set either ${key} or ${key}_FILE, not both`);
      continue;
    }
    if (direct !== undefined && direct !== "") continue;
    const path = filePath || (SECRET_KEYS[key] && fileExists(SECRET_KEYS[key]) ? SECRET_KEYS[key] : undefined);
    if (!path) {
      delete out[key];
      continue;
    }
    try {
      out[key] = readFile(path).trim();
    } catch {
      // The value is never printed; only the path.
      issues.push(`${key}: cannot read secret file ${path}`);
    }
  }
  if (issues.length > 0) throw new ConfigError(issues);
  return out;
}

function readText(path: string): string {
  return readFileSync(path, "utf8");
}

/** Removes empty strings so that zod defaults apply to `FOO=` lines. */
function dropEmpty(env: Env): Env {
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ""));
}

function parse<S extends z.ZodType>(schema: S, keys: readonly string[], env: Env): z.output<S> {
  const resolved = dropEmpty(resolveSecrets(env, keys));
  const res = schema.safeParse(resolved);
  if (!res.success) {
    // Messages carry the key name and the rule, never the value.
    throw new ConfigError(res.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`));
  }
  return res.data;
}

const shapeKeys = (s: { shape: Record<string, unknown> }) => Object.keys(s.shape);

export const loadApiConfig = (env: Env = process.env): ApiConfig => parse(apiSchema, shapeKeys(apiSchema), env);
export const loadEngineConfig = (env: Env = process.env): EngineConfig =>
  parse(engineSchema, shapeKeys(engineSchema), env);
export const loadMigrateConfig = (env: Env = process.env): MigrateConfig =>
  parse(migrateSchema, shapeKeys(migrateSchema), env);

/** Connection URL with the separately supplied password applied. */
export function withPassword(rawUrl: string, password: string | undefined): string {
  if (!password) return rawUrl;
  const u = new URL(rawUrl);
  u.password = password;
  return u.toString();
}

/** Whether the session cookie gets `Secure`. */
export function cookieSecure(c: ApiConfig): boolean {
  return c.SESSION_COOKIE_SECURE === undefined ? c.NODE_ENV === "production" : c.SESSION_COOKIE_SECURE === "true";
}
export const loadRotateConfig = (env: Env = process.env): RotateConfig =>
  parse(rotateSchema, shapeKeys(rotateSchema), env);
export const loadMaintenanceConfig = (env: Env = process.env): MaintenanceConfig =>
  parse(maintenanceSchema, shapeKeys(maintenanceSchema), env);
