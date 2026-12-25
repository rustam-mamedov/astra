import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import diagnosticsChannel from "node:diagnostics_channel";
import type { LookupFunction } from "node:net";
import { VenueError } from "../../venues/errors.js";
import type { VenueMetrics } from "../../venues/metrics.js";
import { computeAmounts } from "../../venues/polymarket/amounts.js";
import { L2Signer } from "../../venues/polymarket/auth.js";
import { ClobClient, orderPayload } from "../../venues/polymarket/clob.js";
import { MAX_BATCH_ORDERS } from "../../venues/polymarket/constants.js";
import { OrderSigner, type BuildOrderInput } from "../../venues/polymarket/order-signing.js";
import { PAPER_CONTRACTS } from "../../venues/paper/domain.js";
import { HttpTransport, ServerClock, type HttpRequest, type RateLimitInfo } from "../../venues/transport.js";
import type { Hex, OrderType, OrderWire, SignedOrder, SubmitResult } from "../../venues/types.js";
import type { AccountKind } from "@astra/shared";
import type {
  CancelOutcome,
  ExecTimings,
  ExecutionAccountKeys,
  SignedMsg,
  SubmitIntent,
  SubmitOutcome,
} from "../ports.js";
import { findEntry, JOURNAL_VERSION, type JournalEntry, type JournalWriter } from "./journal.js";

/**
 * Order executor: the part of execution shared by the worker threads (`worker.ts`) and `EXECUTION_MODE=inline`
 * (`inline.ts`). Per account it holds an `OrderSigner` and an `L2Signer`; per origin one `ClobClient` over its own
 * `HttpTransport` (keep-alive pool, HTTP/2 allowed, `GET /time` every 15 s that also syncs that origin's clock, DNS
 * cached for 60 s). The live origin is the pool's `clobUrl`; a paper account brings the paper venue's loopback origin,
 * opened lazily, and signs under `PAPER_CONTRACTS`. A paper key never reaches the live origin nor a live key the
 * paper one.
 *
 * Submit: build (`computeAmounts`) → sign → one journal `writeSync` for the batch → `signed` → `POST /order`
 * (1) or `POST /orders` (≤ 15) → result. `500 order timed out` is retried once with the same signed order(s): the venue
 * documents it as "rejected before reaching the order book and can be safely resubmitted", and the order hash makes a
 * second copy harmless even if that is wrong. Nothing else is retried here. Cancels go by id only (`DELETE /order`,
 * `/orders`).
 *
 * Timings (`process.hrtime.bigint()`, monotonic and process-wide, so comparable with the engine thread):
 * - `tSignedNs` — after the last signature of the batch, before the journal write;
 * - `tSentNs` — undici `undici:request:bodySent`, published right after the request body was handed to
 *   the socket (`socket.write` for HTTP/1.1, `stream.write` + end for HTTP/2) = "bytes written". Chosen
 *   over `undici:client:sendHeaders` (fires before the body is written) so that gate → bytes covers the
 *   whole request; `sendHeaders` is kept only as the "something reached the wire" signal for `lost`;
 * - `tRespNs` — `undici:request:trailers` = the response is complete (end of body), before it is parsed.
 * Our requests are recognised in those channels by their `POLY_SIGNATURE` header (an HMAC over timestamp,
 * method, path and body, so unique per request); the diagnostics are per thread, like the transport.
 */

export type ExecLog = (level: "info" | "warn" | "error", msg: string, ctx?: Record<string, unknown>) => void;

export interface SubmitSink {
  /** Posted after the journal write, before the HTTP request. */
  signed(msgs: SignedMsg[]): void;
  result(outcomes: SubmitOutcome[], timings: ExecTimings, rateLimit: RateLimitInfo | null): void;
}

export interface ExecutorOptions {
  clobUrl: string;
  journal: JournalWriter;
  /** `JOURNAL_DIR`: resend falls back to the files when the in-memory index missed. */
  journalRoot?: string;
  /** `BUILDER_CODE` (bytes32) or none. */
  builder?: Hex | null;
  chainId?: number;
  /** Sockets of the CLOB pool (all warmed up). */
  connections?: number;
  allowH2?: boolean;
  /** Keep-alive / clock sync period; 0 disables it (tests). */
  keepAliveMs?: number;
  /** A paper worker's executor: the live origin is neither warmed nor kept alive (no live key comes). */
  paperOnly?: boolean;
  /** Lifetime of a pre-signed order. */
  prepareTtlMs?: number;
  metrics?: VenueMetrics;
  log?: ExecLog;
  /** DNS resolver of the pool; defaults to a 60 s cache over `dns.lookup`. */
  lookup?: LookupFunction;
}

const KEEPALIVE_MS = 15_000;
export const PREPARE_TTL_MS = 10 * 60_000;
const DNS_TTL_MS = 60_000;
/**
 * Sockets per paper origin. The paper worker speaks HTTP/1.1 (one request per socket at a time) and answers after the
 * modelled RTT (p50 ≈ 61, p99 ≈ 95–126 ms), where the live venue multiplexes h2 streams: N sockets carry ≈ N / RTT
 * requests per second, so the pool must stand in for the multiplexing (64 ≈ 600+/s per execution worker, above every
 * account's order rate) or paper orders queue in the pool (measured with 2 sockets: p50 of 10 s from gate to send).
 */
const PAPER_CONNECTIONS = 64;
/** Paper sockets opened ahead of use (loopback connects in well under 1 ms; the rest open on demand). */
const PAPER_WARM = 2;

const ZERO_TIMINGS: ExecTimings = { tSignedNs: 0n, tSentNs: 0n, tRespNs: 0n };

/* ---------------------------------------------------------------- DNS cache */

/**
 * `net.connect` lookup with a TTL cache, so that no order waits for DNS more than once a minute. A failed re-resolve
 * keeps serving the last good answer.
 */
export function cachedLookup(
  ttlMs = DNS_TTL_MS,
  resolve: typeof dnsLookup = dnsLookup,
  now: () => number = Date.now,
): LookupFunction {
  const cache = new Map<string, { at: number; addrs: LookupAddress[] }>();
  type Cb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;
  const fn = (
    hostname: string,
    options: { family?: number | string; all?: boolean; hints?: number },
    callback: Cb,
  ): void => {
    const family = options.family === "IPv4" ? 4 : options.family === "IPv6" ? 6 : Number(options.family ?? 0) || 0;
    const key = `${hostname}|${family}`;
    const hit = cache.get(key);
    const deliver = (addrs: LookupAddress[]): void => {
      if (options.all) callback(null, addrs);
      else callback(null, addrs[0]!.address, addrs[0]!.family);
    };
    if (hit && now() - hit.at < ttlMs) {
      process.nextTick(deliver, hit.addrs);
      return;
    }
    resolve(hostname, { family, hints: options.hints, all: true }, (err, addrs) => {
      if (err || addrs.length === 0) {
        if (hit) deliver(hit.addrs);
        else
          callback(
            err ?? Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: "ENOTFOUND" }),
            options.all ? [] : "",
          );
        return;
      }
      cache.set(key, { at: now(), addrs });
      deliver(addrs);
    });
  };
  return fn as unknown as LookupFunction;
}

/* ---------------------------------------------------------------- request probes (timings, rate limit, lost) */

interface Probe {
  /** Requests signed for this probe. */
  expected: number;
  headersSent: number;
  bodySent: number;
  responses: number;
  rateLimits: number;
  tSentNs: bigint;
  tRespNs: bigint;
  rateLimit: RateLimitInfo | null;
  sigs: string[];
}

const probes = new Map<string, Probe[]>();
let hooked = false;

function newProbe(): Probe {
  return {
    expected: 0,
    headersSent: 0,
    bodySent: 0,
    responses: 0,
    rateLimits: 0,
    tSentNs: 0n,
    tRespNs: 0n,
    rateLimit: null,
    sigs: [],
  };
}

function registerProbe(sig: string, p: Probe): void {
  p.expected++;
  p.sigs.push(sig);
  const list = probes.get(sig);
  if (list === undefined) probes.set(sig, [p]);
  else if (!list.includes(p)) list.push(p);
}

function releaseProbe(p: Probe): void {
  for (const sig of p.sigs) {
    const list = probes.get(sig);
    if (!list) continue;
    const i = list.indexOf(p);
    if (i >= 0) list.splice(i, 1);
    if (list.length === 0) probes.delete(sig);
  }
  p.sigs.length = 0;
}

/** `POLY_SIGNATURE` of an undici request (`headers` is a flat `[k, v, …]` array; a string in old versions). */
function signatureOf(headers: unknown): string | undefined {
  if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2) {
      const k = headers[i] as unknown;
      if (typeof k === "string" && k.length === 14 && k.toLowerCase() === "poly_signature")
        return String(headers[i + 1]);
    }
    return undefined;
  }
  if (typeof headers === "string") return /(?:^|\r\n)poly_signature:\s*([^\r\n]+)/i.exec(headers)?.[1];
  return undefined;
}

type ProbeCounter = "headersSent" | "bodySent" | "responses";

function probeOf(request: unknown, counter: ProbeCounter): Probe | undefined {
  if (probes.size === 0) return undefined;
  const sig = signatureOf((request as { headers?: unknown }).headers);
  if (sig === undefined) return undefined;
  // Identical signatures (the same body re-sent within one second) are served first come, first served.
  return probes.get(sig)?.find((p) => p[counter] < p.expected);
}

function hookDiagnostics(): void {
  if (hooked) return;
  hooked = true;
  diagnosticsChannel.subscribe("undici:client:sendHeaders", (msg) => {
    const p = probeOf((msg as { request: unknown }).request, "headersSent");
    if (p) p.headersSent++;
  });
  diagnosticsChannel.subscribe("undici:request:bodySent", (msg) => {
    const t = process.hrtime.bigint();
    const p = probeOf((msg as { request: unknown }).request, "bodySent");
    if (!p) return;
    p.bodySent++;
    if (p.tSentNs === 0n) p.tSentNs = t;
  });
  diagnosticsChannel.subscribe("undici:request:trailers", (msg) => {
    const t = process.hrtime.bigint();
    const p = probeOf((msg as { request: unknown }).request, "responses");
    if (!p) return;
    p.responses++;
    p.tRespNs = t;
  });
}

/** Transport `onRateLimit`: the headers of a response, matched to its probe by the request signature. */
function probeRateLimit(info: RateLimitInfo, req: HttpRequest): void {
  const sig = req.headers?.POLY_SIGNATURE;
  if (sig === undefined) return;
  const p = probes.get(sig)?.find((x) => x.rateLimits < x.expected);
  if (!p) return;
  p.rateLimits++;
  p.rateLimit = info;
}

/** The account's L2 signer, with every signature it produces registered to `probe`. */
function probed(auth: L2Signer, probe: Probe): L2Signer {
  return Object.create(auth, {
    headers: {
      value: (ts: number, method: string, path: string, body?: string | null) => {
        const h = auth.headers(ts, method, path, body);
        registerProbe(h.POLY_SIGNATURE, probe);
        return h;
      },
    },
  }) as L2Signer;
}

/** Something of the request reached the wire: an error after this point leaves the outcome unknown. */
const reachedWire = (p: Probe): boolean => p.headersSent > 0 || p.bodySent > 0;

/* ---------------------------------------------------------------- helpers */

const hr = (): bigint => process.hrtime.bigint();

function asVenueError(err: unknown): VenueError {
  if (err instanceof VenueError) return err;
  return new VenueError("unknown", err instanceof Error ? err.message : String(err));
}

/** Build / validation failures (amounts, tick, unknown account) never reach the venue. */
function invalid(err: unknown): VenueError {
  if (err instanceof VenueError) return err;
  return new VenueError("validation", err instanceof Error ? err.message : String(err));
}

const timedOut = (s: SubmitResult | VenueError): boolean =>
  s instanceof VenueError ? s.reason === "order_timed_out" : s.error?.reason === "order_timed_out";

/** The signed fields of an intent: `submitPrepared` sends only an identical order. */
export function intentFingerprint(i: SubmitIntent): string {
  return [
    i.accountId,
    i.tokenId,
    i.side,
    i.kind,
    i.priceMicros,
    i.sizeMicros,
    i.tif,
    i.postOnly,
    i.negRisk,
    i.tick,
    i.expiration,
  ].join("|");
}

export function buildOrderInput(intent: SubmitIntent, timestampMs: number): BuildOrderInput {
  const { makerAmount, takerAmount } =
    intent.kind === "limit"
      ? computeAmounts({
          type: "LIMIT",
          side: intent.side,
          price: intent.priceMicros,
          size: intent.sizeMicros,
          tickSize: intent.tick,
        })
      : computeAmounts({
          type: "MARKET",
          side: intent.side,
          price: intent.priceMicros,
          amount: intent.sizeMicros,
          tickSize: intent.tick,
        });
  return {
    tokenId: intent.tokenId,
    side: intent.side,
    makerAmount,
    takerAmount,
    negRisk: intent.negRisk,
    orderType: intent.tif,
    postOnly: intent.postOnly,
    expiration: intent.expiration,
    timestamp: timestampMs,
  };
}

function signedMsg(clientOrderId: string, o: SignedOrder): SignedMsg {
  return {
    clientOrderId,
    orderHash: o.orderHash,
    salt: o.order.salt,
    signedTs: Number(o.order.timestamp),
    makerAmount: o.makerAmount,
    takerAmount: o.takerAmount,
  };
}

/** The `SignedOrder` whose `orderPayload` is the journaled body again (resend). */
function signedFromEntry(e: JournalEntry): SignedOrder {
  const body = e.body as { order?: OrderWire; orderType?: OrderType; postOnly?: boolean };
  const o = body.order;
  if (
    !o ||
    typeof o !== "object" ||
    typeof o.makerAmount !== "string" ||
    typeof o.takerAmount !== "string" ||
    typeof body.orderType !== "string"
  ) {
    throw new VenueError("validation", `Journal entry of ${e.clientOrderId} has no signed order`);
  }
  return {
    orderHash: e.orderHash,
    order: o,
    orderType: body.orderType,
    postOnly: body.postOnly === true,
    makerAmount: BigInt(o.makerAmount),
    takerAmount: BigInt(o.takerAmount),
  };
}

/** Wall-clock ms of a monotonic decision time. */
function wallOf(tNs: bigint): number {
  return Date.now() - Number((hr() - tNs) / 1_000_000n);
}

/** One CLOB origin: its connection pool, client and venue clock. */
interface OriginCtx {
  url: string;
  transport: HttpTransport;
  clob: ClobClient;
  clock: ServerClock;
}

interface AccountCtx {
  signer: OrderSigner;
  auth: L2Signer;
  venue: AccountKind;
  origin: OriginCtx;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The origin of an account's keys: live → the pool's URL; paper → a loopback URL other than it. */
export function originOf(keys: Pick<ExecutionAccountKeys, "venue" | "origin">, liveUrl: string): string {
  const same = (a: string) => new URL(a).origin === new URL(liveUrl).origin;
  if ((keys.venue ?? "live") === "live") {
    if (keys.origin !== undefined && !same(keys.origin))
      throw new Error("a live account must use the live CLOB origin");
    return liveUrl;
  }
  if (!keys.origin) throw new Error("a paper account needs the paper venue origin");
  if (same(keys.origin)) throw new Error("a paper account must not use the live CLOB origin");
  if (!LOOPBACK_HOSTS.has(new URL(keys.origin).hostname)) throw new Error("the paper venue origin must be on loopback");
  return keys.origin;
}

/** A pre-signed order held by the executor (opaque outside it). */
export interface PreparedOrder {
  readonly accountId: string;
  readonly fingerprint: string;
  readonly expiresAt: number;
  readonly order: Promise<SignedOrder>;
}

interface Item {
  /** Index in the caller's intent list. */
  slot: number;
  clientOrderId: string;
  order: SignedOrder;
}

/* ---------------------------------------------------------------- executor */

export class Executor {
  /** Clock of the live origin. */
  readonly clock: ServerClock;
  readonly #accounts = new Map<string, AccountCtx>();
  readonly #prepared = new Map<string, PreparedOrder>();
  /** By URL; the live one first, paper ones on the first paper account. */
  private readonly origins = new Map<string, OriginCtx>();
  private readonly live: OriginCtx;
  private started = false;
  private readonly journal: JournalWriter;
  private readonly builder: Hex | undefined;
  private readonly chainId: number | undefined;
  private readonly connections: number;
  private readonly prepareTtlMs: number;
  private readonly log: ExecLog;
  private timers: NodeJS.Timeout[] = [];
  private inflight = 0;

  constructor(private readonly opts: ExecutorOptions) {
    hookDiagnostics();
    this.journal = opts.journal;
    this.builder = opts.builder ?? undefined;
    this.chainId = opts.chainId;
    this.connections = opts.connections ?? 4;
    this.prepareTtlMs = opts.prepareTtlMs ?? PREPARE_TTL_MS;
    this.log = opts.log ?? (() => {});
    this.live = this.newOrigin(opts.clobUrl, this.connections);
    this.clock = this.live.clock;
  }

  private newOrigin(url: string, connections: number): OriginCtx {
    const transport = new HttpTransport({
      origin: url,
      service: "clob",
      connections,
      allowH2: this.opts.allowH2 ?? true,
      metrics: this.opts.metrics,
      lookup: this.opts.lookup ?? cachedLookup(),
      onRateLimit: probeRateLimit,
    });
    const clock = new ServerClock();
    const o: OriginCtx = {
      url,
      transport,
      clob: new ClobClient({ transport, clock, chainId: this.opts.chainId }),
      clock,
    };
    this.origins.set(url, o);
    return o;
  }

  /** Sockets warmed up (and kept alive) per origin. */
  private sockets(o: OriginCtx): number {
    return o === this.live ? this.connections : PAPER_WARM;
  }

  /** A paper origin on first use: warmed up and kept alive like the live one once the executor started. */
  private originFor(url: string): OriginCtx {
    const known = this.origins.get(url);
    if (known) return known;
    const o = this.newOrigin(url, PAPER_CONNECTIONS);
    if (this.started) {
      void this.keepAlive(o);
      this.keepAliveTimer(o);
    }
    return o;
  }

  private keepAliveTimer(o: OriginCtx): void {
    const every = this.opts.keepAliveMs ?? KEEPALIVE_MS;
    if (every > 0) this.timers.push(setInterval(() => void this.keepAlive(o), every).unref());
  }

  /** Clock sync + connection warm-up, then the keep-alive / sync timer. Failures are logged, never thrown. */
  async start(): Promise<void> {
    this.started = true;
    const origins = [...this.origins.values()].filter((o) => !(this.opts.paperOnly && o === this.live));
    await Promise.all(origins.map((o) => this.keepAlive(o)));
    for (const o of origins) this.keepAliveTimer(o);
    this.timers.push(setInterval(() => this.sweepPrepared(), 60_000).unref());
  }

  private async keepAlive(o: OriginCtx): Promise<void> {
    const n = this.sockets(o);
    try {
      await Promise.all([o.clob.syncTime(), n > 1 ? o.transport.warmup("/time", n - 1) : Promise.resolve(0)]);
    } catch (err) {
      this.log("warn", "CLOB keep-alive failed", {
        origin: o === this.live ? "live" : "paper",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  setAccount(keys: ExecutionAccountKeys): void {
    try {
      const venue = keys.venue ?? "live";
      const prev = this.#accounts.get(keys.accountId);
      // An account never moves between venues (its journal entries and orders belong to one).
      if (prev && prev.venue !== venue) throw new Error("the account's venue changed");
      const origin = this.originFor(originOf(keys, this.opts.clobUrl));
      const signer = new OrderSigner({
        privateKey: keys.privateKey,
        wallet: keys.walletAddress,
        builder: this.builder,
        chainId: this.chainId,
        ...(venue === "paper" ? { exchanges: PAPER_CONTRACTS } : {}),
      });
      this.#accounts.set(keys.accountId, { signer, auth: new L2Signer(keys.signerAddress, keys.creds), venue, origin });
    } catch (err) {
      // Never echo the input: the message of a viem key error can quote the key.
      this.#accounts.delete(keys.accountId);
      this.log("error", "Execution account rejected", {
        accountId: keys.accountId,
        error: err instanceof Error ? err.name : "Error",
      });
    }
  }

  removeAccount(accountId: string): void {
    this.#accounts.delete(accountId);
    for (const [h, p] of this.#prepared) if (p.accountId === accountId) this.#prepared.delete(h);
  }

  hasAccount(accountId: string): boolean {
    return this.#accounts.has(accountId);
  }

  /** Requests currently between build and result. */
  get inFlight(): number {
    return this.inflight;
  }

  private account(accountId: string): AccountCtx {
    const a = this.#accounts.get(accountId);
    if (!a) throw new VenueError("validation", `Account ${accountId} is not loaded in the executor`);
    return a;
  }

  /* ---------------------------------------------------------------- submit */

  async submit(intents: readonly SubmitIntent[], sink: SubmitSink): Promise<void> {
    this.inflight++;
    try {
      const outcomes: (SubmitOutcome | undefined)[] = new Array(intents.length);
      const accountId = intents[0]?.accountId;
      const items: Item[] = [];
      const ts = (
        (accountId !== undefined ? this.#accounts.get(accountId)?.origin : undefined) ?? this.live
      ).clock.now();
      for (let i = 0; i < intents.length; i++) {
        const intent = intents[i]!;
        try {
          if (intents.length > MAX_BATCH_ORDERS)
            throw new VenueError(
              "validation",
              `At most ${MAX_BATCH_ORDERS} orders per batch`,
              null,
              null,
              "too_many_orders",
            );
          if (intent.accountId !== accountId)
            throw new VenueError("validation", "A batch holds the orders of one account");
          const order = await this.account(intent.accountId).signer.sign(buildOrderInput(intent, ts));
          items.push({ slot: i, clientOrderId: intent.clientOrderId, order });
        } catch (err) {
          outcomes[i] = { clientOrderId: intent.clientOrderId, ok: false, error: invalid(err), lost: false };
        }
      }
      const tSignedNs = hr();
      await this.journalAndSend(accountId, items, intents, outcomes, tSignedNs, sink);
    } finally {
      this.inflight--;
    }
  }

  /** Journal (one `writeSync`) → `signed` → send. A failed journal write means the orders are not sent. */
  private async journalAndSend(
    accountId: string | undefined,
    items: Item[],
    intents: readonly SubmitIntent[],
    outcomes: (SubmitOutcome | undefined)[],
    tSignedNs: bigint,
    sink: SubmitSink,
  ): Promise<void> {
    if (items.length === 0 || accountId === undefined) {
      sink.result(outcomes as SubmitOutcome[], { ...ZERO_TIMINGS, tSignedNs }, null);
      return;
    }
    const acc = this.#accounts.get(accountId);
    if (!acc) {
      const error = new VenueError("validation", `Account ${accountId} is not loaded in the executor`);
      for (const it of items) outcomes[it.slot] = { clientOrderId: it.clientOrderId, ok: false, error, lost: false };
      sink.result(outcomes as SubmitOutcome[], { ...ZERO_TIMINGS, tSignedNs }, null);
      return;
    }
    const entries: JournalEntry[] = items.map(({ slot, order }) => {
      const intent = intents[slot]!;
      // The exact item `postOrders` sends (`orderPayload` is deterministic) minus `owner`: the API key id is
      // part of the L2 credentials and stays out of the files; a resend puts the account's current one back.
      const { owner: _owner, ...body } = orderPayload(order, acc.auth.apiKey);
      return {
        v: JOURNAL_VERSION,
        clientOrderId: intent.clientOrderId,
        botId: intent.botId,
        accountId,
        venue: acc.venue,
        orderHash: order.orderHash,
        intentTs: wallOf(intent.tDecisionNs),
        signedTs: Number(order.order.timestamp),
        body,
      };
    });
    try {
      this.journal.append(entries);
    } catch (err) {
      const error = new VenueError(
        "unknown",
        `Order journal write failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.log("error", "Order journal write failed, orders not sent", { error: error.message });
      for (const it of items) outcomes[it.slot] = { clientOrderId: it.clientOrderId, ok: false, error, lost: false };
      sink.result(outcomes as SubmitOutcome[], { ...ZERO_TIMINGS, tSignedNs }, null);
      return;
    }
    sink.signed(items.map((it) => signedMsg(it.clientOrderId, it.order)));
    await this.send(acc, items, outcomes, tSignedNs, sink);
  }

  /**
   * `POST /order(s)` with one retry of `order timed out` (whole request or single batch items).
   *
   * What the last answer proves about an order:
   * - sent once: an acceptance or a refusal is final; no answer after bytes went out = `lost`;
   * - sent twice and accepted, or `order timed out` both times: final (the venue documents the latter as a rejection);
   * - sent twice and the second copy refused for any other reason, or without an answer: `lost`. The refusal is about the
   *   second copy only and may even be caused by the first one (a duplicate, or its balance is already reserved).
   */
  private async send(
    acc: AccountCtx,
    items: Item[],
    outcomes: (SubmitOutcome | undefined)[],
    tSignedNs: bigint,
    sink: SubmitSink,
  ): Promise<void> {
    const state: (SubmitResult | VenueError)[] = new Array(items.length);
    const lost: boolean[] = new Array(items.length).fill(false);
    const sentTwice = new Set<number>();
    let todo = items.map((_, k) => k);
    let tSentNs = 0n;
    let tRespNs = 0n;
    let rateLimit: RateLimitInfo | null = null;
    for (let attempt = 0; attempt < 2 && todo.length > 0; attempt++) {
      if (attempt > 0) for (const k of todo) sentTwice.add(k);
      const probe = newProbe();
      try {
        const results = await acc.origin.clob.postOrders(
          probed(acc.auth, probe),
          todo.map((k) => items[k]!.order),
        );
        todo.forEach((k, j) => (state[k] = results[j]!));
      } catch (err) {
        const ve = asVenueError(err);
        const wire = reachedWire(probe);
        for (const k of todo) {
          state[k] = ve;
          lost[k] = wire;
        }
      } finally {
        releaseProbe(probe);
      }
      if (tSentNs === 0n) tSentNs = probe.tSentNs;
      tRespNs = probe.tRespNs !== 0n ? probe.tRespNs : hr();
      rateLimit = probe.rateLimit ?? rateLimit;
      todo = todo.filter((k) => timedOut(state[k]!));
      if (todo.length > 0 && attempt === 0) this.log("warn", "order timed out, retrying once", { orders: todo.length });
    }
    items.forEach((it, k) => {
      const s = state[k]!;
      const { clientOrderId } = it;
      if (s instanceof VenueError)
        outcomes[it.slot] = {
          clientOrderId,
          ok: false,
          error: s,
          lost: !timedOut(s) && (lost[k]! || sentTwice.has(k)),
        };
      else if (!s.ok && !timedOut(s) && sentTwice.has(k))
        outcomes[it.slot] = { clientOrderId, ok: false, error: s.error ?? asVenueError(s.errorMsg), lost: true };
      else outcomes[it.slot] = { clientOrderId, ok: true, result: s };
    });
    sink.result(outcomes as SubmitOutcome[], { tSignedNs, tSentNs, tRespNs }, rateLimit);
  }

  /* ---------------------------------------------------------------- cancel (by id only) */

  async cancel(accountId: string, orderIds: readonly string[]): Promise<CancelOutcome> {
    this.inflight++;
    const t0 = hr();
    const probe = newProbe();
    try {
      const acc = this.account(accountId);
      const result = await acc.origin.clob.cancelOrders(probed(acc.auth, probe), orderIds);
      return {
        ok: true,
        result,
        error: null,
        rateLimit: probe.rateLimit,
        timings: { tSignedNs: t0, tSentNs: probe.tSentNs, tRespNs: probe.tRespNs || hr() },
      };
    } catch (err) {
      return {
        ok: false,
        result: null,
        error: asVenueError(err),
        rateLimit: probe.rateLimit,
        timings: { tSignedNs: t0, tSentNs: probe.tSentNs, tRespNs: probe.tRespNs || hr() },
      };
    } finally {
      releaseProbe(probe);
      this.inflight--;
    }
  }

  /* ---------------------------------------------------------------- resend */

  /** Re-sends the journaled body of `clientOrderId` byte for byte (same signature, same hash). */
  async resend(accountId: string, clientOrderId: string, sink: SubmitSink): Promise<void> {
    this.inflight++;
    try {
      const outcomes: (SubmitOutcome | undefined)[] = [undefined];
      let item: Item;
      let acc: AccountCtx;
      try {
        acc = this.account(accountId);
        const entry =
          this.journal.find(clientOrderId) ??
          (this.opts.journalRoot ? await findEntry(this.opts.journalRoot, clientOrderId) : null);
        if (!entry) throw new VenueError("validation", `Order ${clientOrderId} is not in the journal`);
        if (entry.accountId !== accountId)
          throw new VenueError("validation", `Order ${clientOrderId} belongs to another account`);
        if ((entry.venue ?? "live") !== acc.venue)
          throw new VenueError("validation", `Order ${clientOrderId} was signed for another venue`);
        item = { slot: 0, clientOrderId, order: signedFromEntry(entry) };
      } catch (err) {
        sink.result([{ clientOrderId, ok: false, error: invalid(err), lost: false }], ZERO_TIMINGS, null);
        return;
      }
      const tSignedNs = hr();
      sink.signed([signedMsg(clientOrderId, item.order)]);
      await this.send(acc, [item], outcomes, tSignedNs, sink);
    } finally {
      this.inflight--;
    }
  }

  /* ---------------------------------------------------------------- pre-sign */

  /** Signs now and keeps the order ≤ `prepareTtlMs`; nothing is journaled until `submitPrepared`. */
  async prepare(handle: string, intent: SubmitIntent): Promise<SignedMsg> {
    const acc = this.account(intent.accountId);
    const order = acc.signer.sign(buildOrderInput(intent, acc.origin.clock.now()));
    const p: PreparedOrder = {
      accountId: intent.accountId,
      fingerprint: intentFingerprint(intent),
      expiresAt: Date.now() + this.prepareTtlMs,
      order,
    };
    this.#prepared.set(handle, p);
    try {
      return signedMsg(intent.clientOrderId, await order);
    } catch (err) {
      if (this.#prepared.get(handle) === p) this.#prepared.delete(handle);
      throw err;
    }
  }

  /**
   * Takes a prepared order for sending, synchronously (single use, so a second `submitPrepared` of the same
   * handle is refused at once): present, not expired, same signed fields. A mismatching intent leaves the
   * handle in place.
   */
  claimPrepared(handle: string, intent: SubmitIntent): PreparedOrder | null {
    const p = this.#prepared.get(handle);
    if (!p) return null;
    if (p.expiresAt <= Date.now()) {
      this.#prepared.delete(handle);
      return null;
    }
    if (p.fingerprint !== intentFingerprint(intent)) return null;
    this.#prepared.delete(handle);
    return p;
  }

  /** `claimPrepared` + `sendPrepared` (the worker, where the pool already checked the handle). */
  submitPrepared(handle: string, intent: SubmitIntent, sink: SubmitSink): Promise<void> {
    return this.sendPrepared(this.claimPrepared(handle, intent), handle, intent, sink);
  }

  /** Sends a claimed prepared order under the intent's `clientOrderId` / `botId`. */
  async sendPrepared(p: PreparedOrder | null, handle: string, intent: SubmitIntent, sink: SubmitSink): Promise<void> {
    this.inflight++;
    try {
      const outcomes: (SubmitOutcome | undefined)[] = [undefined];
      let order: SignedOrder;
      try {
        if (!p)
          throw new VenueError(
            "validation",
            `Prepared order ${handle} is missing, expired or does not match the intent`,
          );
        order = await p.order;
      } catch (err) {
        sink.result(
          [{ clientOrderId: intent.clientOrderId, ok: false, error: invalid(err), lost: false }],
          ZERO_TIMINGS,
          null,
        );
        return;
      }
      await this.journalAndSend(
        intent.accountId,
        [{ slot: 0, clientOrderId: intent.clientOrderId, order }],
        [intent],
        outcomes,
        hr(),
        sink,
      );
    } finally {
      this.inflight--;
    }
  }

  private sweepPrepared(): void {
    const now = Date.now();
    for (const [h, p] of this.#prepared) if (p.expiresAt <= now) this.#prepared.delete(h);
  }

  async close(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.#accounts.clear();
    this.#prepared.clear();
    this.journal.close();
    await Promise.allSettled([...this.origins.values()].map((o) => o.transport.close()));
  }

  toJSON(): { clobUrl: string; accounts: number } {
    return { clobUrl: this.opts.clobUrl, accounts: this.#accounts.size };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `Executor(${this.opts.clobUrl}, ${this.#accounts.size} accounts)`;
  }
}
