import { ApiError, ROI_SERIES_MAX_IDS, type ConnectionProgress } from "@astra/shared";
import { describe, expect, it, vi } from "vitest";
import { createHttpApi } from "./http";

interface Call {
  url: string;
  init: RequestInit;
}

function jsonResponse(status: number, body?: unknown, headers: Record<string, string> = {}): Response {
  if (status === 204) return new Response(null, { status });
  return new Response(body === undefined ? "" : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function setup(respond: (call: Call) => Response | Promise<Response>, onUnauthorized = vi.fn()) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return respond(call);
  });
  const api = createHttpApi({ fetch: fetchMock as unknown as typeof fetch, onUnauthorized });
  return { api, calls, onUnauthorized };
}

const headersOf = (c: Call) => c.init.headers as Record<string, string>;
// A fixed UUID v7 used as the Idempotency-Key header value.
const IDEMPOTENCY_ID = ["0190a4b2", "1c3d", "7e4f", "8a5b", "6c7d8e9f0a1b"].join("-");

describe("http api: requests", () => {
  it("splits a long ROI series request into chunks the backend accepts and merges them", async () => {
    const { api, calls } = setup((c) => {
      const ids = new URL(c.url, "http://x").searchParams.get("ids")!.split(",");
      return jsonResponse(200, Object.fromEntries(ids.map((id) => [id, []])));
    });
    const ids = Array.from({ length: ROI_SERIES_MAX_IDS * 2 + 1 }, (_, i) => `b${i}`);
    const out = await api.leaderboard.roiSeries(ids, "24h");
    expect(calls.map((c) => new URL(c.url, "http://x").searchParams.get("ids")!.split(",").length)).toEqual([
      ROI_SERIES_MAX_IDS,
      ROI_SERIES_MAX_IDS,
      1,
    ]);
    expect(Object.keys(out).sort()).toEqual([...ids].sort());
    expect(await api.leaderboard.roiSeries([], "24h")).toEqual({});
    expect(calls).toHaveLength(3);
  });

  it("GET under /api/v1 with query params, same-origin credentials and no CSRF header", async () => {
    const { api, calls } = setup(() => jsonResponse(200, { items: [], nextCursor: null }));
    await api.bots.logs("b1", {
      levels: ["ERROR", "WARN"],
      search: "fill",
      cursor: "c1",
      limit: 50,
    });
    expect(calls).toHaveLength(1);
    const [c] = calls;
    expect(c!.url).toBe("/api/v1/bots/b1/logs?levels=ERROR%2CWARN&search=fill&cursor=c1&limit=50");
    expect(c!.init.method).toBe("GET");
    expect(c!.init.credentials).toBe("same-origin");
    expect(headersOf(c!)["X-Astra-Client"]).toBeUndefined();
    expect(c!.init.body).toBeUndefined();
  });

  it("every non-GET request sends X-Astra-Client: web and a JSON body", async () => {
    const { api, calls } = setup(() => jsonResponse(200, { id: "b1" }));
    await api.bots.stop("b1", "close");
    const c = calls[0]!;
    expect(c.url).toBe("/api/v1/bots/b1/stop");
    expect(c.init.method).toBe("POST");
    expect(headersOf(c)["X-Astra-Client"]).toBe("web");
    expect(headersOf(c)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(c.init.body as string)).toEqual({ mode: "close" });
  });

  it("money mutations send Idempotency-Key", async () => {
    const { api, calls } = setup(() => jsonResponse(200, { id: "b1" }));
    await api.bots.topUp("b1", "12.5", { idempotencyKey: IDEMPOTENCY_ID });
    await api.bots.withdraw("b1", "1", { idempotencyKey: IDEMPOTENCY_ID });
    await api.bots.archive("b1", { withdrawRemaining: true, idempotencyKey: IDEMPOTENCY_ID });
    await api.bots.create({} as never, { start: true, idempotencyKey: IDEMPOTENCY_ID });
    for (const c of calls) expect(headersOf(c)["Idempotency-Key"]).toBe(IDEMPOTENCY_ID);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ amount: "12.5" });
    expect(JSON.parse(calls[2]!.init.body as string)).toEqual({ withdrawRemaining: true });
    // Non-money mutations carry no key.
    await api.bots.pause("b1");
    expect(headersOf(calls[4]!)["Idempotency-Key"]).toBeUndefined();
  });

  it("204 resolves to void", async () => {
    const { api, calls } = setup(() => jsonResponse(204));
    await expect(api.bots.closePosition("b1", "p1", { idempotencyKey: IDEMPOTENCY_ID })).resolves.toBeUndefined();
    await expect(api.system.dismissKillSwitch()).resolves.toBeUndefined();
    expect(calls[0]!.url).toBe("/api/v1/bots/b1/positions/p1/close");
    expect(headersOf(calls[0]!)["Idempotency-Key"]).toBe(IDEMPOTENCY_ID);
    expect(calls[1]!.init.method).toBe("DELETE");
    expect(headersOf(calls[1]!)["X-Astra-Client"]).toBe("web");
  });

  it("builds the export URL with the filters", () => {
    const { api } = setup(() => jsonResponse(200));
    expect(api.bots.exportUrl("b 1", "logs.csv", { levels: ["ERROR"], search: "a&b", period: "7d" })).toBe(
      "/api/v1/bots/b%201/export/logs.csv?levels=ERROR&search=a%26b&period=7d",
    );
    expect(api.bots.exportUrl("b1", "trades.csv")).toBe("/api/v1/bots/b1/export/trades.csv");
  });

  it("an explicit empty selection does not hit the server", async () => {
    const { api, calls } = setup(() => jsonResponse(200, []));
    await expect(api.markets.list({ ids: [] })).resolves.toEqual([]);
    await expect(api.leaderboard.roiSeries([], "7d")).resolves.toEqual({});
    expect(calls).toHaveLength(0);
  });
});

describe("http api: errors", () => {
  it("maps the error body to the shared ApiError", async () => {
    const { api } = setup(() =>
      jsonResponse(409, {
        error: {
          code: "INSUFFICIENT_FREE_CASH",
          message: "Not enough free cash",
          details: { free: "1" },
        },
      }),
    );
    const err = await api.bots.withdraw("b1", "5", { idempotencyKey: IDEMPOTENCY_ID }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      code: "INSUFFICIENT_FREE_CASH",
      message: "Not enough free cash",
      details: { free: "1" },
    });
  });

  it("falls back to a status-based code when the body is not an error body", async () => {
    const { api } = setup(() => new Response("<html>Bad gateway</html>", { status: 502 }));
    const err = await api.bots.list().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("INTERNAL");
    expect((err as ApiError).message).toContain("502");

    const { api: api2 } = setup(() => new Response("", { status: 503 }));
    await expect(api2.system.state()).rejects.toMatchObject({ code: "ENGINE_UNAVAILABLE" });
  });

  it("a network failure becomes an ApiError", async () => {
    const { api } = setup(() => {
      throw new TypeError("Failed to fetch");
    });
    await expect(api.bots.list()).rejects.toBeInstanceOf(ApiError);
  });

  it("401 calls onUnauthorized, except for login and me", async () => {
    const body = { error: { code: "UNAUTHORIZED", message: "Not authenticated" } };
    const { api, onUnauthorized } = setup(() => jsonResponse(401, body));
    await expect(api.bots.list()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    await expect(api.auth.me()).resolves.toBeNull();
    await expect(api.auth.login("admin", "wrong", "UTC")).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("auth.me returns the session; other errors propagate", async () => {
    const ok = setup(() => jsonResponse(200, { username: "admin" }));
    await expect(ok.api.auth.me()).resolves.toEqual({ username: "admin" });
    const down = setup(() => jsonResponse(500, { error: { code: "INTERNAL", message: "boom" } }));
    await expect(down.api.auth.me()).rejects.toMatchObject({ code: "INTERNAL" });
  });
});

describe("http api: test connection (NDJSON)", () => {
  function ndjson(chunks: string[]): Response {
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        for (const c of chunks) ctrl.enqueue(enc.encode(c));
        ctrl.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "application/x-ndjson" },
    });
  }

  const input = {
    name: "Main",
    platform: "polymarket" as const,
    walletAddress: "0x" + "a".repeat(40),
    privateKey: "k",
    relayerApiKey: "r",
  };

  it("streams progress lines (split across chunks) and returns the result", async () => {
    const lines = [
      JSON.stringify({ type: "progress", step: "signer", state: "running" }),
      JSON.stringify({ type: "progress", step: "signer", state: "ok" }),
      JSON.stringify({ type: "result", ok: true, verificationId: "v1" }),
    ].join("\n");
    const { api, calls } = setup(() => ndjson([lines.slice(0, 30), lines.slice(30, 75), lines.slice(75) + "\n"]));
    const progress: ConnectionProgress[] = [];
    const result = await api.accounts.testConnection(input, (p) => progress.push(p), {
      accountId: "a1",
    });
    expect(progress).toEqual([
      { step: "signer", state: "running" },
      { step: "signer", state: "ok" },
    ]);
    expect(result).toEqual({ ok: true, verificationId: "v1" });
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ input, accountId: "a1" });
    expect(headersOf(calls[0]!)["X-Astra-Client"]).toBe("web");
  });

  it("an error before the stream is an ordinary ApiError", async () => {
    const { api } = setup(() => jsonResponse(400, { error: { code: "VALIDATION", message: "input.name: Required" } }));
    await expect(api.accounts.testConnection(input, () => {})).rejects.toMatchObject({
      code: "VALIDATION",
    });
  });

  it("a stream without a result line fails", async () => {
    const { api } = setup(() =>
      ndjson([JSON.stringify({ type: "progress", step: "signer", state: "running" }) + "\n"]),
    );
    await expect(api.accounts.testConnection(input, () => {})).rejects.toBeInstanceOf(ApiError);
  });
});

describe("http api: groups", () => {
  const body = (c: Call) => (c.init.body === undefined ? undefined : JSON.parse(c.init.body as string));

  it("group CRUD and move: paths, methods and bodies", async () => {
    const { api, calls } = setup((c) => (c.init.method === "DELETE" ? jsonResponse(204) : jsonResponse(200, [])));
    await api.groups.list();
    await api.groups.create("Core");
    await api.groups.rename("g1", "Main");
    await api.groups.remove("g1");
    await api.groups.move(["b1", "b2"], "g1");
    await api.groups.move(["b3"], null);
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      "GET /api/v1/groups",
      "POST /api/v1/groups",
      "PATCH /api/v1/groups/g1",
      "DELETE /api/v1/groups/g1",
      "POST /api/v1/groups/move",
      "POST /api/v1/groups/move",
    ]);
    expect(calls.map(body)).toEqual([
      undefined,
      { name: "Core" },
      { name: "Main" },
      undefined,
      { botIds: ["b1", "b2"], groupId: "g1" },
      // No group is an explicit null, not a missing key.
      { botIds: ["b3"], groupId: null },
    ]);
  });

  it("a deleted group's 404 is NOT_FOUND (the dialog treats it as done)", async () => {
    const { api } = setup(() => jsonResponse(404, { error: { code: "NOT_FOUND", message: "Group not found" } }));
    await expect(api.groups.remove("gone")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("overview views send ?group= only inside a group view", async () => {
    const { api, calls } = setup((c) =>
      jsonResponse(200, c.url.includes("activity") ? { items: [], nextCursor: null } : []),
    );
    await api.overview.equity("7d", "live", undefined);
    await api.overview.equity("7d", "live", "g1");
    await api.overview.activity({ limit: 50, scope: "live" });
    await api.overview.activity({ limit: 50, scope: "paper", group: "none" });
    expect(calls.map((c) => c.url)).toEqual([
      "/api/v1/overview/equity?period=7d&scope=live",
      "/api/v1/overview/equity?period=7d&scope=live&group=g1",
      "/api/v1/overview/activity?limit=50&scope=live",
      "/api/v1/overview/activity?limit=50&scope=paper&group=none",
    ]);
  });

  it("create bot sends groupId only when one is picked", async () => {
    const { api, calls } = setup(() => jsonResponse(200, { id: "b1" }));
    await api.bots.create({} as never, { start: false, idempotencyKey: IDEMPOTENCY_ID });
    await api.bots.create({} as never, { start: true, groupId: undefined, idempotencyKey: IDEMPOTENCY_ID });
    await api.bots.create({} as never, { start: true, groupId: "g1", idempotencyKey: IDEMPOTENCY_ID });
    expect(calls.map(body)).toEqual([
      { input: {}, start: false },
      { input: {}, start: true },
      { input: {}, start: true, groupId: "g1" },
    ]);
  });
});
