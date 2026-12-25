import { L2Signer } from "../venues/polymarket/auth.js";
import { ClobClient } from "../venues/polymarket/clob.js";
import { DataApiClient } from "../venues/polymarket/data-api.js";
import { GammaClient } from "../venues/polymarket/gamma.js";
import { checkGeoblock, type GeoblockResult } from "../venues/polymarket/geoblock.js";
import { OnchainClient } from "../venues/polymarket/onchain.js";
import type { OrderSigner } from "../venues/polymarket/order-signing.js";
import { HttpTransport, ServerClock } from "../venues/transport.js";
import type { Address } from "../venues/types.js";
import { resolveDepositWallet, type ProbeCredentials, type ProbeEndpoints, type ResolvedWallet } from "./env.js";
import { ProbeAbort, ProbeGuard, type PreflightReport } from "./guard.js";
import type { ProbeName, ProbeResult, ProbeStatus, Scrubber } from "./result.js";

/** Tunables of one run (CLI flags; tests shrink the waits). */
export interface ProbeOptions {
  /** ≤ `MAX_PROBE_RISK_MICROS` ($5). */
  maxRiskMicros: bigint;
  /** `--market`: condition id or Gamma slug; otherwise each probe picks one. */
  market?: string;
  /** latency: `GET /time` samples. */
  latencySamples: number;
  /** latency: TCP / TLS / WS samples. */
  connectSamples: number;
  /** P1: how long to watch the resting BUY and the control order after the crossing SELL. */
  p1WatchMs: number;
  /** P2: how long to stay silent after the last heartbeat. */
  p2WaitMs: number;
  /** P2: heartbeat interval while the orders are placed. */
  p2HeartbeatMs: number;
  /** P3: orders per transport mode. */
  p3Samples: number;
  /** P5: ages of the signed `timestamp`, seconds. */
  p5AgesSec: number[];
  /** P8: token counts to try. */
  p8Sizes: number[];
  /** P8: how long to collect `book` snapshots per step. */
  p8WaitMs: number;
  /** P1 / P6: also try the complementary-token match when the budget allows. */
  complementary: boolean;
  /** Polling: fills, balances, trades. */
  pollMs: number;
  pollTimeoutMs: number;
  /** Max Gamma markets a probe scans for a suitable book. */
  scanMarkets: number;
}

export const DEFAULT_OPTIONS: Omit<ProbeOptions, "maxRiskMicros"> = {
  latencySamples: 200,
  connectSamples: 20,
  p1WatchMs: 15_000,
  p2WaitMs: 16_000,
  p2HeartbeatMs: 4_000,
  p3Samples: 20,
  p5AgesSec: [5, 30, 120, 600, 3600],
  p8Sizes: [50, 100, 200, 500, 600, 700, 800, 900, 1000, 2000, 5000],
  p8WaitMs: 8_000,
  complementary: false,
  pollMs: 1_000,
  pollTimeoutMs: 30_000,
  scanMarkets: 150,
};

/** What earlier probes of an `all` run leave for later ones. */
export interface SharedState {
  /** Shares bought by earlier probes, per token (micros). */
  inventory: Map<string, bigint>;
  /** Set when a preflight saw cash < $5: later trading probes are BLOCKED without calling the venue. */
  cashBelowFloor: boolean;
}

export interface AccountServices {
  wallet: ResolvedWallet;
  clob: ClobClient;
  /** CLOB key of the probe's nonce (0; the live smoke uses the Astra key, nonce 1). */
  auth: L2Signer;
  signer: OrderSigner;
}

/**
 * Venue clients of a run. Built from endpoints and credentials only; the CLOB key is derived lazily (only the
 * trading probes need it) and its secret / passphrase are registered with the scrubber at once.
 */
export class ProbeServices {
  readonly clock = new ServerClock();
  readonly clobTransport: HttpTransport;
  readonly clob: ClobClient;
  readonly gamma: GammaClient;
  readonly relayerTransport: HttpTransport;
  readonly dataTransport: HttpTransport;
  private readonly geoblockTransport: HttpTransport;
  private readonly extra: HttpTransport[] = [];
  private walletP: Promise<ResolvedWallet> | null = null;
  private readonly accounts = new Map<number, Promise<AccountServices>>();
  private onchain_: OnchainClient | null;
  private data_: DataApiClient | null = null;
  private readonly keys = new Map<number, Promise<L2Signer>>();

  private readonly creds_: ProbeCredentials | null;

  /**
   * `creds` may be null for the probes that need no account (latency, P8). `chain`: Polygon RPC URLs
   * (`POLYGON_RPC_URLS`) or, in tests, a ready client.
   */
  constructor(
    readonly endpoints: ProbeEndpoints,
    creds: ProbeCredentials | null,
    private readonly scrubber: Scrubber,
    private readonly chain: { rpcUrls?: readonly string[]; onchain?: OnchainClient } = {},
  ) {
    this.creds_ = creds;
    this.onchain_ = chain.onchain ?? null;
    if (creds) scrubber.add(...creds.secretValues());
    this.clobTransport = new HttpTransport({ origin: endpoints.clob, service: "clob", connections: 4 });
    this.clob = new ClobClient({ transport: this.clobTransport, clock: this.clock });
    this.gamma = new GammaClient(new HttpTransport({ origin: endpoints.gamma, service: "gamma", connections: 2 }), {
      onMalformed: () => {},
    });
    this.relayerTransport = new HttpTransport({ origin: endpoints.relayer, service: "relayer", connections: 1 });
    this.dataTransport = new HttpTransport({ origin: endpoints.data, service: "data", connections: 1 });
    this.geoblockTransport = new HttpTransport({ origin: endpoints.geoblock, service: "geoblock", connections: 1 });
  }

  /** The probe account; BLOCKED when the env has no keys. */
  get creds(): ProbeCredentials {
    if (!this.creds_)
      throw new ProbeAbort(
        "BLOCKED",
        "precondition",
        "Probe credentials are not configured (see scripts/probes/README.md)",
      );
    return this.creds_;
  }

  geoblock(): Promise<GeoblockResult> {
    return checkGeoblock(this.geoblockTransport);
  }

  /** Deposit wallet derived from the signer and confirmed by the Relayer `/deployed`. */
  wallet(): Promise<ResolvedWallet> {
    this.walletP ??= resolveDepositWallet(this.creds, this.relayerTransport);
    return this.walletP;
  }

  /** CLOB key of `nonce` (created or derived with an L1 signature). Nonce 1 is P2's second key. */
  clobKey(nonce: number): Promise<L2Signer> {
    let p = this.keys.get(nonce);
    if (!p) {
      p = (async () => {
        await this.clob.syncTime();
        const c = await this.clob.createOrDeriveApiKey(this.creds.account, nonce);
        this.scrubber.add(c.secret, c.passphrase);
        return new L2Signer(this.creds.signerAddress, c);
      })();
      this.keys.set(nonce, p);
    }
    return p;
  }

  /** The account with the CLOB key of `nonce` (0: the probe key; 1: the Astra key of the live smoke). */
  account(nonce = 0): Promise<AccountServices> {
    let p = this.accounts.get(nonce);
    if (!p) {
      p = (async () => {
        const wallet = await this.wallet();
        const auth = await this.clobKey(nonce);
        return { wallet, clob: this.clob, auth, signer: this.creds.orderSigner(wallet.wallet) };
      })();
      this.accounts.set(nonce, p);
    }
    return p;
  }

  /** Polygon reads (pUSD balance, approvals, wallet code); built on first use. */
  onchain(): OnchainClient {
    this.onchain_ ??= new OnchainClient({ rpcUrls: this.chain.rpcUrls });
    return this.onchain_;
  }

  /** Data API (positions, value). */
  data(): DataApiClient {
    this.data_ ??= new DataApiClient(this.dataTransport);
    return this.data_;
  }

  /** A separate CLOB client on its own pool (P3). Closed with the services. */
  newClob(o: { allowH2: boolean; connections?: number }): { clob: ClobClient; transport: HttpTransport } {
    const transport = new HttpTransport({
      origin: this.endpoints.clob,
      service: "clob",
      connections: o.connections ?? 1,
      allowH2: o.allowH2,
    });
    this.extra.push(transport);
    return { clob: new ClobClient({ transport, clock: this.clock }), transport };
  }

  async close(): Promise<void> {
    const all = [this.clobTransport, this.relayerTransport, this.dataTransport, this.geoblockTransport, ...this.extra];
    await Promise.allSettled(all.map((t) => t.close()));
  }
}

/** Collects one probe's output. */
export class Recorder {
  readonly startedAt = new Date().toISOString();
  readonly observations: Record<string, unknown> = {};
  readonly raw: unknown[] = [];

  constructor(readonly probe: ProbeName) {}

  note(key: string, value: unknown): void {
    this.observations[key] = value;
  }

  push(label: string, value: unknown): void {
    this.raw.push({ label, at: new Date().toISOString(), value });
  }

  finish(status: ProbeStatus, conclusion: string): ProbeResult {
    return {
      probe: this.probe,
      status,
      startedAt: this.startedAt,
      finishedAt: new Date().toISOString(),
      conclusion,
      observations: this.observations,
      raw: this.raw,
    };
  }
}

export interface TradingSession {
  guard: ProbeGuard;
  account: AccountServices;
  preflight: PreflightReport;
}

export interface ProbeContext {
  services: ProbeServices;
  options: ProbeOptions;
  shared: SharedState;
  scrubber: Scrubber;
  rec: Recorder;
  signal: AbortSignal;
  log(line: string): void;
  /** Guard + preflight (once per probe); the runner cleans it up in `finally`. */
  trading(): Promise<TradingSession>;
}

export type Probe = (ctx: ProbeContext) => Promise<ProbeResult>;

/** Builds a probe's context; `onGuard` lets the runner (and its signal handler) reach the guard. */
export function probeContext(x: {
  probe: ProbeName;
  services: ProbeServices;
  options: ProbeOptions;
  shared: SharedState;
  scrubber: Scrubber;
  signal: AbortSignal;
  log: (line: string) => void;
  onGuard: (g: ProbeGuard) => void;
  /** CLOB key nonce of the trading session (default 0). */
  keyNonce?: number;
}): ProbeContext {
  let session: Promise<TradingSession> | null = null;
  const rec = new Recorder(x.probe);
  return {
    services: x.services,
    options: x.options,
    shared: x.shared,
    scrubber: x.scrubber,
    rec,
    signal: x.signal,
    log: x.log,
    trading() {
      session ??= (async () => {
        const account = await x.services.account(x.keyNonce ?? 0);
        const guard = new ProbeGuard({
          clob: account.clob,
          auth: account.auth,
          wallet: account.wallet.wallet as Address,
          geoblock: () => x.services.geoblock(),
          maxRiskMicros: x.options.maxRiskMicros,
          log: x.log,
        });
        x.onGuard(guard);
        rec.note("wallet", { address: account.wallet.wallet, kind: account.wallet.kind });
        const preflight = await guard.preflight();
        rec.note("preflight", preflight);
        for (const [token, shares] of x.shared.inventory) guard.addInventory(token, shares);
        return { guard, account, preflight };
      })();
      return session;
    },
  };
}
