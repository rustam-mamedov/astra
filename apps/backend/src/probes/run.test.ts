import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { testKey } from "../../test/fixtures/polymarket/golden.js";
import { CHEAP, runCli, wireMarketWs } from "../../test/fakes/probe-kit.js";
import { startProbeVenue, type ProbeVenue } from "../../test/fakes/probe-services.js";
import type { FakeVenueRules } from "../../test/fakes/fake-clob.js";
import { loadProbeCredentials, ProbeEnvError } from "./env.js";
import { REDACTED, Scrubber } from "./result.js";
import { main, USAGE } from "./run.js";

/** CLI runner and secret handling: usage errors, BLOCKED paths, leftovers, signals, scrubbing. */

const RULES: FakeVenueRules = { minSize: "shares", matching: true, balances: true, maxOrderAgeSec: 600 };

let v: ProbeVenue | null = null;
afterEach(async () => {
  await v?.close();
  v = null;
});

async function venue(rules: FakeVenueRules = RULES): Promise<ProbeVenue> {
  v = await startProbeVenue({ rules });
  v.addMarket(structuredClone(CHEAP));
  wireMarketWs(v);
  return v;
}

const liveOrders = (x: ProbeVenue) => [...x.clob.orders.values()].filter((o) => o.status === "LIVE");
const orderPosts = (x: ProbeVenue) =>
  x.clob.requests.filter((r) => r.method === "POST" && r.path.startsWith("/order")).length;

async function cli(argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, { env: {}, stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
  return { code, out, err };
}

describe("run.ts arguments", () => {
  it("usage errors exit 2 before touching anything", async () => {
    for (const argv of [
      [],
      ["P10"],
      ["P4", "P5"],
      ["P4", "--max-risk-usd", "5.01"],
      ["P4", "--max-risk-usd", "0"],
      ["P4", "--max-risk-usd", "abc"],
      ["P4", "--bogus"],
    ]) {
      const r = await cli(argv);
      expect(r.code, argv.join(" ")).toBe(2);
      expect(r.err.join("\n")).toContain("Usage:");
    }
  });

  it("-h prints the usage", async () => {
    const r = await cli(["-h"]);
    expect(r.code).toBe(0);
    expect(r.out).toEqual([USAGE]);
  });
});

describe("run.ts outcomes", () => {
  it("without credentials: account probes BLOCKED (keys named, no values), latency / P8 still run", async () => {
    const x = await venue();
    const env = { POLYMARKET_SIGNER_PRIVATE_KEY: "0xnot-a-key-but-secret-looking" };
    const r = await runCli(x, ["P7"], { env });
    expect(r.results[0]).toMatchObject({ probe: "P7", status: "BLOCKED" });
    expect(r.results[0]!.conclusion).toContain("POLYMARKET_SIGNER_PRIVATE_KEY");
    expect(r.everything).not.toContain("not-a-key-but-secret-looking");
    expect(r.code).toBe(0);
    const l = await runCli(x, ["latency"], { env: {} });
    expect(l.results[0]!.status).toBe("PASS");
  });

  it("cash below $5: the first trading probe is BLOCKED and every later one is skipped without orders", async () => {
    const x = await venue({ ...RULES, deadManWindowMs: 300 });
    x.setCash("4.50");
    const r = await runCli(x, ["all"]);
    const by = Object.fromEntries(r.results.map((p) => [p.probe, p]));
    for (const p of ["P4", "P5", "P3", "P6", "P1", "P2"]) expect(by[p]!.status, p).toBe("BLOCKED");
    expect(by.P4!.observations.abort).toMatchObject({ reason: "cash", cash: "4.5" });
    expect(by.P5!.conclusion).toContain("earlier probe");
    for (const p of ["latency", "P7", "P8"]) expect(["PASS", "FINDING"], p).toContain(by[p]!.status);
    expect(orderPosts(x)).toBe(0);
    expect(r.code).toBe(0);
  });

  it("geoblocked → BLOCKED, nothing placed", async () => {
    const x = await venue();
    x.services.geoblock = { blocked: true, country: "XX", region: "", ip: "198.51.100.9" };
    const r = await runCli(x, ["P4"]);
    expect(r.results[0]).toMatchObject({ status: "BLOCKED", observations: { abort: { reason: "geoblock" } } });
    expect(orderPosts(x)).toBe(0);
    expect(r.everything).not.toContain("198.51.100.9"); // the public IP is scrubbed
  });

  it("a foreign open order → BLOCKED, untouched", async () => {
    const x = await venue();
    const first = await runCli(x, ["P4"]);
    expect(first.results[0]!.status).toBe("PASS");
    // Resurrect one of P4's (cancelled) orders as the owner's live order.
    const any = [...x.clob.orders.values()][0]!;
    any.status = "LIVE";
    const deletes = () => x.clob.requests.filter((q) => q.method === "DELETE").length;
    const [posts, dels] = [orderPosts(x), deletes()];
    const r = await runCli(x, ["P4"]);
    expect(r.results[0]).toMatchObject({ status: "BLOCKED", observations: { abort: { reason: "foreign_orders" } } });
    expect(orderPosts(x)).toBe(posts);
    expect(deletes()).toBe(dels);
    expect(any.status).toBe("LIVE");
    expect(x.clob.forbiddenCalls).toEqual([]);
  });

  it("orders left after cleanup → FAIL and exit 1", async () => {
    const x = await venue();
    x.clob.fail("DELETE /order", { status: 500, body: { error: "internal" } }, 50);
    x.clob.fail("DELETE /orders", { status: 500, body: { error: "internal" } }, 50);
    const r = await runCli(x, ["P4"]);
    expect(r.code).toBe(1);
    expect(r.results[0]!.status).toBe("FAIL");
    expect(r.results[0]!.conclusion).toContain("LEFTOVER PROBE ORDERS");
    expect((r.results[0]!.observations.cleanup as { leftovers: string[] }).leftovers.length).toBeGreaterThan(0);
    expect(x.clob.forbiddenCalls).toEqual([]);
  });

  it("SIGTERM mid-probe: cancels the probe's orders, result FAIL, exit 143; a second signal exits at once", async () => {
    const x = await venue({ ...RULES, deadManWindowMs: 60_000 });
    let handler: ((s: NodeJS.Signals) => void) | null = null;
    const exits: number[] = [];
    const fire = (async () => {
      for (let i = 0; i < 200 && liveOrders(x).length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      handler!("SIGTERM");
      handler!("SIGTERM");
    })();
    const r = await runCli(x, ["P2"], {
      options: { p2WaitMs: 5_000 },
      onSignal: (h) => {
        handler = h;
        return () => {};
      },
      exit: (c) => exits.push(c),
    });
    await fire;
    expect(r.code).toBe(143);
    expect(r.results[0]!.status).toBe("FAIL");
    expect(r.results[0]!.conclusion).toContain("Interrupted by SIGTERM");
    expect(exits[0]).toBe(143);
    expect(liveOrders(x)).toHaveLength(0);
    expect(x.clob.forbiddenCalls).toEqual([]);
  });
});

describe("secrets", () => {
  const pk = testKey("secret-check");

  it("credentials never serialise their keys", async () => {
    const { privateKeyToAccount } = await import("viem/accounts");
    const addr = privateKeyToAccount(pk).address;
    const c = loadProbeCredentials({
      POLYMARKET_SIGNER_PRIVATE_KEY: pk.slice(2),
      POLYMARKET_SIGNER_ADDRESS: addr,
      POLYMARKET_RELAYER_API_KEY: "relayer-key-value-123",
      POLYMARKET_RELAYER_API_KEY_ADDRESS: addr,
    });
    for (const s of [JSON.stringify(c), inspect(c), String(Object.keys(c))]) {
      expect(s.toLowerCase()).not.toContain(pk.slice(2).toLowerCase());
      expect(s).not.toContain("relayer-key-value-123");
    }
    expect(c.secretValues()).toEqual([pk, "relayer-key-value-123"]);
  });

  it("env errors name the keys, never the values", () => {
    const other = testKey("someone-else");
    const bad = () =>
      loadProbeCredentials({
        POLYMARKET_SIGNER_PRIVATE_KEY: other,
        POLYMARKET_SIGNER_ADDRESS: "0x0000000000000000000000000000000000000001",
        POLYMARKET_RELAYER_API_KEY: "relayer-key-value-123",
        POLYMARKET_RELAYER_API_KEY_ADDRESS: "0x0000000000000000000000000000000000000001",
      });
    expect(bad).toThrow(ProbeEnvError);
    try {
      bad();
    } catch (err) {
      expect(String(err)).not.toContain(other.slice(2));
      expect(String(err)).toContain("POLYMARKET_SIGNER_ADDRESS");
    }
    expect(() =>
      loadProbeCredentials({ POLYMARKET_SIGNER_PRIVATE_KEY: "short-value", POLYMARKET_RELAYER_API_KEY: "x" }),
    ).toThrow(
      "Missing or malformed probe env: POLYMARKET_SIGNER_ADDRESS, POLYMARKET_SIGNER_PRIVATE_KEY, POLYMARKET_RELAYER_API_KEY, POLYMARKET_RELAYER_API_KEY_ADDRESS",
    );
  });

  it("the scrubber redacts registered values (any case, with or without 0x) and secret-named fields", () => {
    const s = new Scrubber();
    s.add(pk, "api-secret-xyz", "tiny");
    const out = s.value({
      msg: `signed with ${pk.toUpperCase().replace("0X", "0x")} and ${pk.slice(2)}`,
      nested: [{ err: new Error(`bad api-secret-xyz`) }],
      secret: "anything",
      POLY_PASSPHRASE: "p",
      relayer_api_key: "k",
      ip: "203.0.113.7",
      amount: 5_000_000n,
      tiny: "tiny",
    }) as Record<string, unknown>;
    const text = JSON.stringify(out);
    expect(text.toLowerCase()).not.toContain(pk.slice(2).toLowerCase());
    expect(text).not.toContain("api-secret-xyz");
    expect(out).toMatchObject({
      secret: REDACTED,
      POLY_PASSPHRASE: REDACTED,
      relayer_api_key: REDACTED,
      ip: REDACTED,
      amount: "5000000",
      tiny: "tiny",
    });
  });
});
