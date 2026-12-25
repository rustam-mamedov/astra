import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { apiSchema } from "./env.js";
import {
  ConfigError,
  cookieSecure,
  loadApiConfig,
  loadEngineConfig,
  loadMigrateConfig,
  resolveSecrets,
  withPassword,
} from "./load.js";

const key = () => randomBytes(32).toString("base64");
// A syntactically valid argon2id string; not a hash of anything real.
const FAKE_HASH = "$argon2id$v=19$m=65536,t=3,p=4$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g";

const apiEnv = (over: Record<string, string | undefined> = {}) => ({
  DATABASE_URL: "postgres://astra@db:5432/astra",
  REDIS_URL: "redis://redis:6379",
  ADMIN_USERNAME: "admin",
  ADMIN_PASSWORD_HASH: FAKE_HASH,
  COMMAND_TRANSIT_KEY: key(),
  PUBLIC_ORIGIN: "https://astra.example.com/",
  ...over,
});

const issuesOf = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as ConfigError).issues;
  }
  throw new Error("expected a ConfigError");
};

describe("loadApiConfig", () => {
  it("parses a minimal env with defaults", () => {
    const c = loadApiConfig(apiEnv());
    expect(c.API_PORT).toBe(3000);
    expect(c.NODE_ENV).toBe("production");
    expect(c.PUBLIC_ORIGIN).toBe("https://astra.example.com");
    expect(c.TRUST_PROXY).toBe(false);
    expect(c.SESSION_TTL_DAYS).toBe(30);
    expect(cookieSecure(c)).toBe(true);
  });

  it("treats empty values as unset (defaults apply)", () => {
    expect(loadApiConfig(apiEnv({ API_PORT: "" })).API_PORT).toBe(3000);
  });

  it("fails fast with key names but never values", () => {
    const secret = "super-secret-value";
    const issues = issuesOf(() => loadApiConfig(apiEnv({ ADMIN_PASSWORD_HASH: secret, API_PORT: "abc" })));
    expect(issues.join("\n")).toContain("ADMIN_PASSWORD_HASH");
    expect(issues.join("\n")).toContain("API_PORT");
    expect(issues.join("\n")).not.toContain(secret);
  });

  it("requires the transit key to be 32 bytes base64", () => {
    const issues = issuesOf(() => loadApiConfig(apiEnv({ COMMAND_TRANSIT_KEY: Buffer.alloc(16).toString("base64") })));
    expect(issues[0]).toMatch(/^COMMAND_TRANSIT_KEY/);
  });

  it("rejects TRUST_PROXY=true and parses a CIDR list", () => {
    expect(issuesOf(() => loadApiConfig(apiEnv({ TRUST_PROXY: "true" })))[0]).toMatch(/TRUST_PROXY/);
    expect(loadApiConfig(apiEnv({ TRUST_PROXY: "172.20.0.0/16, 10.0.0.1" })).TRUST_PROXY).toEqual([
      "172.20.0.0/16",
      "10.0.0.1",
    ]);
  });

  it("lets SESSION_COOKIE_SECURE override the production default", () => {
    expect(cookieSecure(loadApiConfig(apiEnv({ SESSION_COOKIE_SECURE: "false" })))).toBe(false);
    expect(cookieSecure(loadApiConfig(apiEnv({ NODE_ENV: "development" })))).toBe(false);
  });

  it("does not know the master key", () => {
    expect(Object.keys(apiSchema.shape)).not.toContain("ASTRA_MASTER_KEY");
  });
});

describe("resolveSecrets", () => {
  const keys = ["ADMIN_PASSWORD_HASH", "DATABASE_PASSWORD", "ASTRA_MASTER_KEY", "API_PORT"];

  it("reads X_FILE and trims it", () => {
    const out = resolveSecrets(
      { DATABASE_PASSWORD_FILE: "/s/db" },
      keys,
      () => false,
      (p) => (p === "/s/db" ? "pw\n" : ""),
    );
    expect(out.DATABASE_PASSWORD).toBe("pw");
  });

  it("falls back to the default docker secret path when it exists", () => {
    const read: string[] = [];
    const out = resolveSecrets(
      {},
      keys,
      (p) => p === "/run/secrets/astra_admin_password_hash",
      (p) => {
        read.push(p);
        return "hash";
      },
    );
    expect(out.ADMIN_PASSWORD_HASH).toBe("hash");
    expect(read).toEqual(["/run/secrets/astra_admin_password_hash"]);
  });

  it("only touches the keys it is given (the api never reads the master key file)", () => {
    const read: string[] = [];
    resolveSecrets(
      { ASTRA_MASTER_KEY_FILE: "/s/master" },
      Object.keys(apiSchema.shape),
      () => true,
      (p) => {
        read.push(p);
        return "x";
      },
    );
    expect(read).not.toContain("/s/master");
    expect(read).not.toContain("/run/secrets/astra_master_key");
  });

  it("rejects X together with X_FILE and reports unreadable files by path only", () => {
    expect(issuesOf(() => resolveSecrets({ DATABASE_PASSWORD: "a", DATABASE_PASSWORD_FILE: "/f" }, keys))[0]).toMatch(
      /either/,
    );
    const issues = issuesOf(() =>
      resolveSecrets(
        { DATABASE_PASSWORD_FILE: "/missing" },
        keys,
        () => false,
        () => {
          throw new Error("ENOENT");
        },
      ),
    );
    expect(issues[0]).toBe("DATABASE_PASSWORD: cannot read secret file /missing");
  });

  it("leaves an absent optional secret absent", () => {
    expect(resolveSecrets({}, keys, () => false).DATABASE_PASSWORD).toBeUndefined();
  });
});

describe("loadEngineConfig / loadMigrateConfig", () => {
  const base = {
    DATABASE_URL: "postgres://astra@db/astra",
    REDIS_URL: "redis://redis:6379",
    COMMAND_TRANSIT_KEY: key(),
  };

  it("simulates unless live mode is set, and requires two RPC providers in live mode only", () => {
    const sim = loadEngineConfig(base);
    expect(sim.VENUE_MODE).toBe("sim");
    expect(sim.METRICS_PORT).toBe(9464);
    expect(issuesOf(() => loadEngineConfig({ ...base, VENUE_MODE: "live" }))[0]).toMatch(/POLYGON_RPC_URLS/);
    const live = loadEngineConfig({
      ...base,
      VENUE_MODE: "live",
      POLYGON_RPC_URLS: "https://a.example, https://b.example",
    });
    expect(live.POLYGON_RPC_URLS).toHaveLength(2);
  });

  it("venue endpoints are TLS; plain http / ws only on loopback (fakes)", () => {
    const sim = { ...base, VENUE_MODE: "sim" };
    expect(loadEngineConfig({ ...sim, POLYMARKET_CLOB_URL: "http://127.0.0.1:4010" }).POLYMARKET_CLOB_URL).toBe(
      "http://127.0.0.1:4010",
    );
    expect(issuesOf(() => loadEngineConfig({ ...sim, POLYMARKET_CLOB_URL: "http://clob.polymarket.com" }))[0]).toMatch(
      /POLYMARKET_CLOB_URL/,
    );
    expect(issuesOf(() => loadEngineConfig({ ...sim, POLYMARKET_WS_USER_URL: "ws://ws.example/ws/user" }))[0]).toMatch(
      /POLYMARKET_WS_USER_URL/,
    );
    expect(
      issuesOf(() => loadEngineConfig({ ...base, POLYGON_RPC_URLS: "https://a.example, http://b.example" }))[0],
    ).toMatch(/POLYGON_RPC_URLS/);
  });

  it("migrate needs only the database and redis settings", () => {
    expect(loadMigrateConfig({ DATABASE_URL: base.DATABASE_URL, REDIS_URL: base.REDIS_URL }).DATABASE_POOL_MAX).toBe(
      10,
    );
    expect(issuesOf(() => loadMigrateConfig({ DATABASE_URL: "mysql://x", REDIS_URL: base.REDIS_URL }))[0]).toMatch(
      /DATABASE_URL/,
    );
  });
});

describe("withPassword", () => {
  it("injects and URL-encodes the password", () => {
    expect(withPassword("postgres://astra@db:5432/astra", "p@ss/w")).toBe("postgres://astra:p%40ss%2Fw@db:5432/astra");
    expect(withPassword("postgres://astra@db/astra", undefined)).toBe("postgres://astra@db/astra");
  });
});
