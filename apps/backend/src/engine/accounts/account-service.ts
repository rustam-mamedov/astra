import {
  ACCOUNT_STATUS_LABELS,
  ACCOUNT_STATUS_PRIORITY,
  fromDec,
  notional,
  toDec,
  type Account,
  type AccountCredentialsInput,
  type AccountStatus,
  type ConnectionProgress,
  type Position,
  type TestConnectionResult,
} from "@astra/shared";
import { setTimeout as sleep } from "node:timers/promises";
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { toAccount } from "../../api/read/mappers.js";
import type { CommandContext } from "../../bus/command-consumer.js";
import type { CommandPayload } from "../../bus/commands.js";
import { KEYS } from "../../bus/keys.js";
import { ApiError, notFound, validation } from "../../common/errors.js";
import { newId } from "../../common/ids.js";
import { withTimeout } from "../../common/timeout.js";
import { EnvelopeError, type SecretBox } from "../../crypto/envelope.js";
import { applyLiveCash, loadAccounts, NO_AGGREGATES } from "../../db/account-view.js";
import type { Db } from "../../db/client.js";
import * as s from "../../db/schema.js";
import { isVenueError, VenueError } from "../../venues/errors.js";
import { paperCreds, paperKeyOf } from "../../venues/paper/account-venue.js";
import { PaperVenueError } from "../../venues/paper/types.js";
import type {
  AccountCredentials,
  AccountHandle,
  AccountVenue,
  Address,
  ClobCredentials,
  ConnectionStepName,
  ConnectionStepState,
  Hex,
  RedeemMarket,
  RedeemOutcome,
  VenuePosition,
} from "../../venues/types.js";
import type { AccountRow, AccountServiceOptions, AccountTradingListener, Live } from "./account-types.js";
import { accountRow, ensureNameFree, liveRow, requireBox, uniqueViolation, walletOwner } from "./checks.js";
import { HEARTBEAT_NOT_ARMED, HeartbeatChain } from "./heartbeat-chain.js";
import { ACCOUNT_MESSAGES, errText, fmtUsd, maskSecret, relayerErrorText } from "./messages.js";
import { PaperAccountCommands } from "./paper-accounts.js";

export type { AccountTradingListener, AccountTradingState } from "./account-types.js";

/** Approvals are re-read on-chain every 5 minutes; every sync reads cash, positions and the L2 check. */
const APPROVALS_REFRESH_MS = 5 * 60_000;
/** The account turns `error` when the venue has been unreachable this long. */
const NETWORK_DOWN_ERROR_MS = 60_000;
/** Shutdown waits at most this long for syncs in flight. */
const STOP_SYNC_WAIT_MS = 2_000;

/** The paper venue must answer within this at startup (ready, then each key's ack). */
const PAPER_READY_MS = 2_000;
const PAPER_PREFIX = "[Paper] ";

interface StatusView {
  status: AccountStatus;
  message: string | null;
}

interface StoredSecrets {
  privateKey: string;
  relayerApiKey: string;
  clobCreds: ClobCredentials;
}

/**
 * Accounts in the engine: test connection, create / update credentials with the encrypted store, approvals, rename,
 * delete, periodic sync with status by priority and the per-account heartbeat chain. Every command handler validates
 * and throws its `ApiError` before any effect, except where the effect is the command itself (a venue call that fails).
 * The commands only paper accounts have live in `paper-accounts.ts`.
 */
export class AccountService {
  private readonly live = new Map<string, Live>();
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Relayer transactions of one wallet go one at a time (approvals, redeem): they share the wallet nonce. */
  private readonly relayerLocks = new Map<string, Promise<unknown>>();
  private syncTimer: NodeJS.Timeout | undefined;
  /** Per-account periodic sync in flight: a slow or locked account never holds up the others. */
  private readonly syncing = new Map<string, Promise<void>>();
  private stopped = false;
  private paperUpOff: (() => void) | null = null;
  private trading: AccountTradingListener | null = null;
  /** Live accounts `openLiveEarly` opened ahead of `start()` (their credentials, null: not opened): not yet handed to the trading core. */
  private readonly early = new Map<string, AccountCredentials | null>();
  /** `start()` ran: the trading core listens, syncs may run. */
  private started = false;

  /** Create / deposit / withdraw of paper accounts. */
  readonly paper: PaperAccountCommands;

  constructor(private readonly o: AccountServiceOptions) {
    this.paper = new PaperAccountCommands(o, {
      withLock: (id, fn) => this.withLock(id, fn),
      open: (row) => this.openPaper(row),
      liveOf: (row) => this.liveOf(row),
      refresh: (l, force) => this.refresh(l, force),
      trading: () => this.trading,
      stopped: () => this.stopped,
    });
  }

  /** Set before `start()`: the trading core then sees every account that opens. */
  setTradingListener(l: AccountTradingListener): void {
    this.trading = l;
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private get db(): Db {
    return this.o.db;
  }

  /* ---------------------------------------------------------------- lifecycle */

  /**
   * Opens the live accounts and starts their heartbeat chains before the trading state loads, so the
   * first live heartbeat after a restart never waits on it. The trading core learns of them in `start()`.
   */
  async openLiveEarly(): Promise<void> {
    const rows = await this.db.select().from(s.accounts).where(isNull(s.accounts.deletedAt));
    for (const row of rows) if (row.kind !== "paper" && !this.live.has(row.id)) this.openLive(row, false);
  }

  /**
   * Loads the accounts, opens them (the live ones `openLiveEarly` opened are handed to the trading core) and starts their
   * heartbeat chains; the first sync runs in the background.
   */
  async start(): Promise<void> {
    const rows = await this.db.select().from(s.accounts).where(isNull(s.accounts.deletedAt));
    // Live accounts first (the paper venue never delays them), then paper ones once it answers.
    const paper = rows.filter((r) => r.kind === "paper");
    for (const row of rows) {
      if (row.kind === "paper") continue;
      const early = this.early.get(row.id);
      const l = this.live.get(row.id);
      if (early === undefined || !l) this.openLive(row);
      else if (l.handle && early) this.trading?.opened(row.id, l.handle, early);
    }
    this.early.clear();
    this.started = true;
    await Promise.all(paper.map((row) => this.openPaper(row)));
    const pv = this.o.paper?.venue;
    if (pv) {
      // A paper account deleted while paper trading was off (or the venue down) still has an open
      // wallet; every time the venue comes up it is closed (idempotent).
      this.paperUpOff = pv.on("up", () => void this.paper.closeDeletedWallets());
      if (pv.health().up) void this.paper.closeDeletedWallets();
    }
    this.o.log.info(
      {
        accounts: rows.length - paper.length,
        paperAccounts: paper.length,
        venue: this.o.venue.venue,
        heartbeat: this.o.heartbeatEnabled,
      },
      "accounts loaded",
    );
    const tick = () => {
      for (const id of this.live.keys()) void this.syncOne(id);
    };
    tick();
    this.syncTimer = setInterval(tick, this.o.syncIntervalMs);
    this.syncTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.paperUpOff?.();
    this.paperUpOff = null;
    await Promise.allSettled([...this.live.values()].map((l) => l.chain?.stop()));
    // A sync may be queued behind a long command (`setupApprovals` waits up to minutes for the Relayer): shutdown
    // does not wait for it; the queued sync sees `stopped` and does nothing.
    await Promise.race([Promise.allSettled([...this.syncing.values()]), sleep(STOP_SYNC_WAIT_MS)]);
    for (const l of this.live.values()) {
      if (!l.handle) continue;
      if (!this.early.has(l.id)) this.trading?.closed(l.id);
      this.venueOf(l).close(l.handle);
    }
    this.live.clear();
  }

  /** The `AccountVenue` an account goes through. */
  private venueOf(l: Live): AccountVenue {
    return l.kind === "paper" && this.o.paper ? this.o.paper.accounts : this.o.venue;
  }

  /** The open handle of a non-deleted account. */
  handle(accountId: string): AccountHandle | null {
    return this.live.get(accountId)?.handle ?? null;
  }

  isOpen(accountId: string): boolean {
    return this.handle(accountId) !== null;
  }

  private decrypt(row: AccountRow): StoredSecrets {
    if (!this.o.box || !row.secrets) throw new EnvelopeError("No master key or no secrets");
    const f = this.o.box.open(row.id, row.secrets);
    const clobCreds = JSON.parse(f.clobCreds ?? "null") as ClobCredentials | null;
    if (!f.privateKey || !f.relayerApiKey || !clobCreds?.apiKey || !clobCreds.secret || !clobCreds.passphrase) {
      throw new EnvelopeError("Incomplete secrets");
    }
    return { privateKey: f.privateKey, relayerApiKey: f.relayerApiKey, clobCreds };
  }

  private credentialsOf(row: AccountRow, sec: StoredSecrets): AccountCredentials {
    return {
      walletAddress: row.walletAddress as Address,
      signerAddress: row.signerAddress as Address,
      privateKey: sec.privateKey as Hex,
      relayerApiKey: sec.relayerApiKey,
      clobCreds: sec.clobCreds,
    };
  }

  private track(row: AccountRow): Live {
    const l: Live = {
      id: row.id,
      name: row.name,
      kind: row.kind === "paper" ? "paper" : "live",
      wallet: row.walletAddress as Address,
      handle: null,
      chain: null,
      hardError: null,
      networkDownSince: null,
      lastApprovalsAt: this.now(),
      rederived: false,
      lastSignature: null,
      lastStatus: row.status as AccountStatus,
    };
    this.live.set(row.id, l);
    return l;
  }

  /**
   * Opens a paper account — the venue ready (≤ 2 s), its key registered (≤ 2 s ack), then the handle.
   * Otherwise the account is in `error` "Paper trading is unavailable" at once (the core learns it synchronously) and
   * the periodic sync tries again. `l`: the entry of an account that failed before (late reopen).
   */
  private async openPaper(row: AccountRow, l: Live = this.track(row)): Promise<Live> {
    const p = this.o.paper;
    try {
      if (!p) throw new Error("paper trading is not enabled");
      if (!(await p.venue.ready(PAPER_READY_MS))) throw new Error("paper venue not ready");
      const creds = this.credentialsOf(row, this.decrypt(row));
      await withTimeout(
        p.venue.registerKey(paperKeyOf(row.id, creds)),
        PAPER_READY_MS,
        "paper key registration timed out",
      );
      // A delete / stop that ran meanwhile wins: the key stays unused.
      if (this.stopped || this.live.get(row.id) !== l) return l;
      const h = p.accounts.open(row.id, creds, { approvalsOk: true });
      // The trading side refuses a paper account without a paper origin: the handle is kept only once it took it.
      this.trading?.opened(row.id, h, creds, "paper");
      l.handle = h;
      l.hardError = null;
      this.startChain(l);
    } catch (err) {
      l.hardError = ACCOUNT_MESSAGES.paperUnavailable;
      this.trading?.state(row.id, {
        status: "error",
        message: l.hardError,
        closedOnly: false,
      });
      const level = p ? "warn" : "debug";
      this.o.log[level](
        { accountId: row.id, reason: err instanceof EnvelopeError ? err.name : errText(err) },
        "paper account could not be opened",
      );
    }
    return l;
  }

  /** The paper venue lost the key (a `401` on the heartbeat): register it again. */
  private reregister(l: Live): Promise<void> {
    return this.withLock(l.id, async () => {
      const p = this.o.paper;
      if (!p || l.kind !== "paper" || this.live.get(l.id) !== l || !l.handle) return;
      const [row] = await this.db.select().from(s.accounts).where(eq(s.accounts.id, l.id));
      if (!row) return;
      await p.venue.registerKey(paperKeyOf(l.id, this.credentialsOf(row, this.decrypt(row))));
    }).catch((err: unknown) =>
      this.o.log.warn({ accountId: l.id, err: errText(err) }, "paper key re-registration failed"),
    );
  }

  /** Opens a live account and starts its heartbeat chain; `notify` false: the trading core learns of it in `start()`. */
  private openLive(row: AccountRow, notify = true): Live {
    const l = this.track(row);
    if (!notify) this.early.set(row.id, null);
    try {
      const creds = this.credentialsOf(row, this.decrypt(row));
      l.handle = this.o.venue.open(row.id, creds, { approvalsOk: row.approvalsOk });
      if (notify) this.trading?.opened(row.id, l.handle, creds);
      else this.early.set(row.id, creds);
    } catch (err) {
      // Never log the error object of a decryption: only its class.
      l.hardError = ACCOUNT_MESSAGES.undecryptable;
      this.o.log.error(
        { accountId: row.id, reason: err instanceof Error ? err.name : "unknown" },
        "account secrets could not be opened",
      );
    }
    this.startChain(l);
    return l;
  }

  private startChain(l: Live): void {
    if (!this.o.heartbeatEnabled || !l.handle || this.stopped) return;
    const handle = l.handle;
    const venue = this.venueOf(l);
    l.chain = new HeartbeatChain({
      send: (id) => venue.heartbeat(handle, id),
      onWarn: (failures, err) => this.o.log.warn({ accountId: l.id, failures, err: errText(err) }, HEARTBEAT_NOT_ARMED),
      onAuthError: () => void (l.kind === "paper" ? this.reregister(l) : this.syncOne(l.id)),
    });
    l.chain.start();
  }

  private async closeLive(l: Live): Promise<void> {
    await l.chain?.stop();
    l.chain = null;
    if (l.handle) {
      this.trading?.closed(l.id);
      this.venueOf(l).close(l.handle);
    }
    l.handle = null;
  }

  /** Serialises work on one account (commands, periodic sync, heartbeat-triggered sync). */
  private withLock<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
    return serial(this.locks, accountId, fn);
  }

  /**
   * Redeems resolved markets of the account through the venue. Takes the account's Relayer lock only, so
   * syncs and commands go on meanwhile. Throws when the account is not open or the transaction failed.
   */
  redeem(
    accountId: string,
    markets: readonly RedeemMarket[],
    onSubmitted: (txId: string) => void,
  ): Promise<RedeemOutcome> {
    return serial(this.relayerLocks, accountId, async () => {
      const { h, v } = this.mustOpen(accountId);
      return v.redeem(h, markets, onSubmitted);
    });
  }

  /** Waits for a redeem submitted before a restart; throws when the account is not open or it failed. */
  redeemWait(accountId: string, txId: string): Promise<RedeemOutcome> {
    return serial(this.relayerLocks, accountId, async () => {
      const { h, v } = this.mustOpen(accountId);
      return v.redeemWait(h, txId);
    });
  }

  /** Markets whose payouts are final on chain; empty when the account is not open. */
  async redeemable(accountId: string, conditionIds: readonly string[]): Promise<Set<string>> {
    const o = this.opened(accountId);
    return o ? o.v.redeemable(o.h, conditionIds) : new Set();
  }

  /** Data API positions of the account's wallet; throws when the account is not open. */
  async positions(accountId: string): Promise<VenuePosition[]> {
    const { h, v } = this.mustOpen(accountId);
    return v.positions(h);
  }

  /** Outcome token balances of the account's wallet; throws when the account is not open. */
  async tokenBalances(accountId: string, tokenIds: readonly string[]): Promise<Map<string, bigint>> {
    const { h, v } = this.mustOpen(accountId);
    return v.tokenBalances(h, tokenIds);
  }

  /** Venue cash of the account's wallet; throws when the account is not open. */
  async cash(accountId: string): Promise<bigint> {
    const { h, v } = this.mustOpen(accountId);
    return (await v.balances(h)).cash;
  }

  /** The open handle of an account and the venue it goes through (the paper venue for a paper account). */
  private opened(accountId: string): { h: AccountHandle; v: AccountVenue } | null {
    const l = this.live.get(accountId);
    return l?.handle ? { h: l.handle, v: this.venueOf(l) } : null;
  }

  private mustOpen(accountId: string): { h: AccountHandle; v: AccountVenue } {
    const o = this.opened(accountId);
    if (!o) throw new Error("the account is not open");
    return o;
  }

  /* ---------------------------------------------------------------- sync & status */

  /** Syncs every account (each on its own; one already in flight is joined, not repeated). */
  async syncAll(): Promise<void> {
    await Promise.allSettled([...this.live.keys()].map((id) => this.syncOne(id)));
  }

  /** Out-of-cycle sync (the trading core asks after a fill or an order failure that may change cash). */
  requestSync(id: string): void {
    if (this.live.has(id)) void this.syncOne(id);
  }

  /**
   * Background sync of one account under its lock. While one is in flight (or queued behind a long command such
   * as `setupApprovals`) further ticks skip that account. The `Live` object is looked up inside the lock, so a
   * sync queued before `updateCredentials` runs on the new keys.
   */
  private syncOne(id: string): Promise<void> {
    // Before `start()` the trading core does not listen yet (a sync may re-derive keys): the first tick syncs them.
    if (!this.started) return Promise.resolve();
    let p = this.syncing.get(id);
    if (!p) {
      p = this.withLock(id, async () => {
        const l = this.live.get(id);
        if (l) await this.syncLive(l, false);
      })
        .catch(() => {})
        .finally(() => this.syncing.delete(id));
      this.syncing.set(id, p);
    }
    return p;
  }

  /**
   * One sync: on-chain cash, Data API positions (value, unattributed), the L2 close-only check (also
   * the credentials check), approvals every 5 min. A manual sync (`Sync now`) always re-reads approvals and
   * throws `ACCOUNT_NOT_TRADABLE` `Sync failed: …` when it fails.
   */
  private async syncLive(l: Live, manual: boolean): Promise<void> {
    if (this.stopped || this.live.get(l.id) !== l) return;
    if (!l.handle && l.kind === "paper" && this.o.paper) await this.reopenPaper(l);
    const h = l.handle;
    if (!h) {
      await this.refresh(l);
      if (manual)
        throw new ApiError("ACCOUNT_NOT_TRADABLE", `Sync failed: ${l.hardError ?? ACCOUNT_MESSAGES.undecryptable}`);
      return;
    }
    const readApprovals = manual || this.now() - l.lastApprovalsAt >= APPROVALS_REFRESH_MS;
    const venue = this.venueOf(l);
    try {
      const readAt = this.now();
      const [balances, positions, closedOnly, approvals] = await Promise.all([
        venue.balances(h),
        venue.positions(h),
        venue.closedOnly(h),
        readApprovals ? venue.approvals(h) : Promise.resolve(null),
      ]);
      l.networkDownSince = null;
      l.rederived = false;
      l.hardError = closedOnly ? ACCOUNT_MESSAGES.closeOnly : null;
      if (approvals) l.lastApprovalsAt = this.now();
      const positionsValue = positions.reduce((a, p) => a + p.currentValue, 0n);
      await this.db
        .update(s.accounts)
        .set({
          realCashMicros: balances.cash,
          positionsValueMicros: positionsValue,
          ...(approvals ? { approvalsOk: approvals.ok } : {}),
          lastSyncedAt: new Date(readAt),
          updatedAt: new Date(this.now()),
        })
        .where(eq(s.accounts.id, l.id));
      await this.writeUnattributed(l, positions);
      await this.refresh(l);
    } catch (err) {
      if (isVenueError(err) && err.kind === "auth" && !l.rederived) {
        const r = await this.rederive(l, h);
        // Only a rejected re-derive spends the one attempt; a network failure is retried next sync.
        if (r === "ok" || r === "rejected") l.rederived = true;
        if (r === "ok") return this.syncLive(l, manual);
        if (r === "unavailable" || r === "unsaved") {
          const message =
            r === "unsaved"
              ? "Could not save the re-derived CLOB key — retrying"
              : this.classifySyncError(l, new VenueError("network", "CLOB key re-derive unreachable"));
          await this.refresh(l);
          if (manual) throw new ApiError("ACCOUNT_NOT_TRADABLE", `Sync failed: ${message}`);
          return;
        }
      }
      const message = this.classifySyncError(l, err);
      await this.refresh(l);
      if (manual) throw new ApiError("ACCOUNT_NOT_TRADABLE", `Sync failed: ${message}`);
      this.o.log.warn({ accountId: l.id, err: errText(err) }, "account sync failed");
    }
  }

  /**
   * After an L2 `401`, derive the CLOB key once more and store it. `rejected` when the venue refuses it,
   * `unavailable` when it could not be reached, `unsaved` when the new key could not be stored (neither counts as
   * the one attempt).
   */
  private async rederive(l: Live, h: AccountHandle): Promise<"ok" | "rejected" | "unavailable" | "unsaved"> {
    if (l.kind === "paper") return this.rederivePaper(l, h);
    let creds: ClobCredentials;
    try {
      creds = await this.o.venue.deriveCreds(h);
    } catch (err) {
      this.o.log.warn({ accountId: l.id, err: errText(err) }, "CLOB credentials re-derive failed");
      // Only a venue refusal spends the one attempt; an unclassified failure is retried by the next sync.
      const refused =
        isVenueError(err) &&
        err.kind !== "network" &&
        err.kind !== "rate_limit" &&
        err.kind !== "restart" &&
        err.kind !== "unknown";
      return refused ? "rejected" : "unavailable";
    }
    try {
      const [row] = await this.db.select().from(s.accounts).where(eq(s.accounts.id, l.id));
      if (!row || !this.o.box) return "rejected";
      const sec = this.decrypt(row);
      const secrets = this.o.box.seal(l.id, {
        privateKey: sec.privateKey,
        relayerApiKey: sec.relayerApiKey,
        clobCreds: JSON.stringify(creds),
      });
      await this.db
        .update(s.accounts)
        .set({ secrets, updatedAt: new Date(this.now()) })
        .where(eq(s.accounts.id, l.id));
      // The handle already signs with the new credentials; the execution workers get them too.
      this.trading?.opened(l.id, h, this.credentialsOf(row, { ...sec, clobCreds: creds }));
      this.o.log.info({ accountId: l.id }, "CLOB credentials re-derived after 401");
      return "ok";
    } catch (err) {
      this.o.log.error({ accountId: l.id, err: errText(err) }, "storing re-derived CLOB credentials failed");
      return "unsaved";
    }
  }

  /** A paper key is derived locally (always the same); "re-derive" = register it at the venue again. */
  private async rederivePaper(l: Live, h: AccountHandle): Promise<"ok" | "rejected" | "unavailable"> {
    const p = this.o.paper;
    if (!p) return "unavailable";
    try {
      const [row] = await this.db.select().from(s.accounts).where(eq(s.accounts.id, l.id));
      if (!row) return "rejected";
      const sec = this.decrypt(row);
      const creds = this.credentialsOf(row, { ...sec, clobCreds: paperCreds(sec.privateKey as Hex) });
      await p.venue.registerKey(paperKeyOf(l.id, creds));
      this.trading?.opened(l.id, h, creds, "paper");
      return "ok";
    } catch (err) {
      this.o.log.warn({ accountId: l.id, err: errText(err) }, "paper key re-registration failed");
      return err instanceof PaperVenueError && err.code !== "unavailable" ? "rejected" : "unavailable";
    }
  }

  /**
   * A paper account that failed to open (venue down at startup) opens once the venue answers; its
   * orders are reconciled (`recovered`) before the sync goes on. Called under the account lock.
   */
  private async reopenPaper(l: Live): Promise<void> {
    const [row] = await this.db
      .select()
      .from(s.accounts)
      .where(and(eq(s.accounts.id, l.id), isNull(s.accounts.deletedAt)));
    if (!row) return;
    await this.openPaper(row, l);
    if (!l.handle) return;
    this.o.log.info({ accountId: l.id }, "paper account opened after the paper venue came up");
    try {
      await this.trading?.recovered?.(l.id);
    } catch (err) {
      this.o.log.warn({ accountId: l.id, err: errText(err) }, "paper account recovery failed");
    }
  }

  /** Records a failed sync on the account state and returns the text for `Sync failed: …`. */
  private classifySyncError(l: Live, err: unknown): string {
    if (isVenueError(err)) {
      if (err.kind === "auth") return (l.hardError = ACCOUNT_MESSAGES.authRejected);
      if (err.reason === "banned") return (l.hardError = ACCOUNT_MESSAGES.banned);
      if (err.kind === "close_only") return (l.hardError = ACCOUNT_MESSAGES.closeOnly);
    }
    if (!isVenueError(err)) {
      // Not the venue (a database write, a bug): no network-down clock, no internal text in the UI.
      this.o.log.error({ accountId: l.id, err: errText(err) }, "account sync failed internally");
      return "Internal error — retrying";
    }
    l.networkDownSince ??= this.now();
    return err.kind === "network" ? "Network error" : errText(err);
  }

  private statusOf(l: Live, a: Account): StatusView {
    const candidates: StatusView[] = [];
    // A paper account is never geoblocked and has no approvals.
    const geo = l.kind === "paper" ? null : this.o.geoblock();
    if (geo) candidates.push({ status: "error", message: geo });
    if (l.hardError) candidates.push({ status: "error", message: l.hardError });
    if (l.networkDownSince !== null && this.now() - l.networkDownSince > NETWORK_DOWN_ERROR_MS) {
      candidates.push({
        status: "error",
        message: l.kind === "paper" ? ACCOUNT_MESSAGES.paperUnavailable : ACCOUNT_MESSAGES.networkDown,
      });
    }
    if (a.kind === "live" && !a.approvalsOk)
      candidates.push({ status: "approvals_required", message: ACCOUNT_MESSAGES.approvalsMissing });
    const gap = -fromDec(a.unallocated);
    if (gap > 0n)
      candidates.push({
        status: "balance_mismatch",
        message: `Real cash is ${fmtUsd(gap, "ceil")} below the cash allocated to bots`,
      });
    candidates.push({ status: "connected", message: null });
    const rank = (v: StatusView) => ACCOUNT_STATUS_PRIORITY.indexOf(v.status);
    return candidates.reduce((best, v) => (rank(v) < rank(best) ? v : best));
  }

  /**
   * Recomputes the status; on a change stores it, notifies (deduplicated per local day) and publishes
   * `account:{id}`. The event also goes out when anything else visible changed, or with `force`.
   */
  private async refresh(l: Live, force = false): Promise<Account | null> {
    const [a] = await loadAccounts(this.db, [l.id]);
    if (!a) return null;
    // The core knows the fills this reading does not contain and the bots' cash before the database does.
    this.trading?.setRealCash(l.id, fromDec(a.realCash), Date.parse(a.lastSyncedAt));
    const cash = this.trading?.cash(l.id);
    if (cash) applyLiveCash(a, cash);
    const st = this.statusOf(l, a);
    const prev = l.lastStatus;
    if (st.status !== a.status || st.message !== (a.statusMessage ?? null)) {
      await this.db
        .update(s.accounts)
        .set({ status: st.status, statusMessage: st.message, updatedAt: new Date(this.now()) })
        .where(eq(s.accounts.id, l.id));
      a.status = st.status;
      if (st.message) a.statusMessage = st.message;
      else delete a.statusMessage;
    }
    l.lastStatus = st.status;
    this.trading?.state(l.id, {
      status: st.status,
      message: st.message,
      closedOnly: l.hardError === ACCOUNT_MESSAGES.closeOnly,
    });
    const { lastSyncedAt: _t, ...visible } = a;
    const signature = JSON.stringify(visible);
    if (force || signature !== l.lastSignature) {
      l.lastSignature = signature;
      await this.o.events.publish(`account:${l.id}`, { type: "account", account: a });
    }
    if (st.status !== prev)
      await this.notifyStatus(a, prev).catch((err: unknown) =>
        this.o.log.warn({ err: errText(err) }, "notification failed"),
      );
    return a;
  }

  private async notifyStatus(a: Account, prev: AccountStatus): Promise<void> {
    const link = `/accounts/${a.id}`;
    // Notifications about a paper account carry the "[Paper]" prefix.
    const tag = a.kind === "paper" ? PAPER_PREFIX : "";
    if (prev === "error" && a.status !== "error") {
      await this.o.notifier.notify({
        severity: "info",
        title: `${tag}${a.name} reconnected`,
        message: "The account passed the connection check again. Bots in error can be resumed.",
        link,
        dedupeKey: `account:${a.id}:reconnected`,
      });
    }
    if (a.status === "connected") return;
    const auth = a.statusMessage === ACCOUNT_MESSAGES.authRejected;
    await this.o.notifier.notify({
      severity: a.status === "error" ? "error" : "warning",
      title: `${tag}${auth ? `${a.name}: credentials rejected` : `${a.name}: ${ACCOUNT_STATUS_LABELS[a.status].toLowerCase()}`}`,
      message: auth
        ? "Polymarket rejected the account credentials (401). Update the credentials to reconnect."
        : (a.statusMessage ?? ACCOUNT_STATUS_LABELS[a.status]),
      link,
      dedupeKey: `account:${a.id}:${a.status}`,
    });
  }

  /**
   * Account positions minus its bots' positions still on the wallet (open, or resolved and not redeemed yet —
   * a losing one is never redeemed), per token (> 0), with the mark price.
   */
  private async writeUnattributed(l: Live, positions: readonly VenuePosition[]): Promise<void> {
    const tokens = [...new Set(positions.map((p) => p.assetId))];
    // Only the tokens the venue reports: the bots' losing positions accumulate forever.
    const held =
      tokens.length === 0
        ? []
        : await this.db
            .select({
              tokenId: s.positions.tokenId,
              shares: sql<bigint>`coalesce(sum(${s.positions.sharesMicros}), 0)::int8`,
            })
            .from(s.positions)
            .where(
              and(
                eq(s.positions.accountId, l.id),
                inArray(s.positions.tokenId, tokens),
                // Open, resolved and not redeemed yet, or lost (a losing token stays on the wallet: it is never redeemed).
                or(
                  eq(s.positions.status, "open"),
                  and(
                    eq(s.positions.status, "resolved"),
                    or(ne(s.positions.redeemStatus, "redeemed"), eq(s.positions.payoutMicros, 0n)),
                  ),
                ),
              ),
            )
            .groupBy(s.positions.tokenId);
    const byToken = new Map(held.map((h) => [h.tokenId, BigInt(h.shares)]));
    const opened = new Date(this.now()).toISOString();
    const out: Position[] = [];
    for (const p of positions) {
      const shares = p.size - (byToken.get(p.assetId) ?? 0n);
      if (shares <= 0n) continue;
      out.push({
        id: `unattributed:${l.id}:${p.assetId}`,
        accountId: l.id,
        botId: null,
        marketId: p.conditionId,
        outcome: p.outcome,
        shares: toDec(shares),
        avgPrice: toDec(p.avgPrice),
        currentPrice: toDec(p.curPrice),
        status: "open",
        realizedPnl: "0",
        unrealizedPnl: toDec(notional(shares, p.curPrice - p.avgPrice, "halfEven")),
        openedAt: opened,
      });
    }
    await this.o.redis.set(KEYS.unattributed(l.id), JSON.stringify(out));
  }

  /* ---------------------------------------------------------------- lookups & validation */

  /**
   * The open account; call inside `withLock`. A row read before the lock may be stale: a `delete` that held the
   * lock has already closed the account, and reopening it from the old row would revive its keys.
   */
  private liveOf(row: AccountRow): Live {
    const l = this.live.get(row.id);
    if (!l) throw notFound("Account");
    return l;
  }

  private sealInput(
    box: SecretBox,
    accountId: string,
    input: AccountCredentialsInput,
    clobCreds: ClobCredentials,
  ): Buffer {
    return box.seal(accountId, {
      privateKey: input.privateKey.trim(),
      relayerApiKey: input.relayerApiKey.trim(),
      clobCreds: JSON.stringify(clobCreds),
    });
  }

  /* ---------------------------------------------------------------- commands */

  async testConnection(
    p: CommandPayload<"account.testConnection">,
    ctx: CommandContext,
  ): Promise<TestConnectionResult> {
    const existing = p.accountId ? await liveRow(this.db, p.accountId) : undefined;
    const progress = (step: ConnectionStepName, state: ConnectionStepState, message?: string) =>
      ctx.progress((message === undefined ? { step, state } : { step, state, message }) satisfies ConnectionProgress);
    const out = await this.o.venue.verifyAccount(p.input, progress, {
      checkWallet: async (wallet) => {
        if (existing && existing.walletAddress.toLowerCase() !== wallet.toLowerCase())
          return ACCOUNT_MESSAGES.walletImmutable;
        const owner = await walletOwner(this.db, wallet, existing?.id);
        return owner ? ACCOUNT_MESSAGES.walletTaken(owner.name) : null;
      },
    });
    if (!out.ok) return { ok: false, failedStep: out.failedStep, error: out.error };
    const v = out.account;
    const verificationId = await this.o.verifications.put(p.input, existing?.id ?? null, v);
    return {
      ok: true,
      verificationId,
      walletAddress: v.walletAddress,
      walletType: v.walletType,
      signerAddress: v.signerAddress,
      cash: toDec(v.cash),
      positionsValue: toDec(v.positionsValue),
      approvalsOk: v.approvalsOk,
    };
  }

  async create(p: CommandPayload<"account.create">): Promise<{ accountId: string }> {
    const { input } = p;
    await ensureNameFree(this.db, input.name);
    const owner = await walletOwner(this.db, input.walletAddress);
    if (owner) throw validation(ACCOUNT_MESSAGES.walletTaken(owner.name));
    const box = requireBox(this.o.box);
    const v = await this.o.verifications.take(p.verificationId, input, null);
    const id = newId();
    const now = new Date(this.now());
    let row: AccountRow | undefined;
    try {
      [row] = await this.db
        .insert(s.accounts)
        .values({
          id,
          name: input.name,
          platform: input.platform,
          walletAddress: v.walletAddress,
          walletType: v.walletType,
          signerAddress: v.signerAddress,
          secrets: this.sealInput(box, id, input, v.clobCreds),
          secretsMask: { privateKey: maskSecret(input.privateKey), relayerApiKey: maskSecret(input.relayerApiKey) },
          approvalsOk: v.approvalsOk,
          status: v.approvalsOk ? "connected" : "approvals_required",
          statusMessage: v.approvalsOk ? null : ACCOUNT_MESSAGES.approvalsMissing,
          realCashMicros: v.cash,
          positionsValueMicros: v.positionsValue,
          lastSyncedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
    } catch (err) {
      throw uniqueViolation(err, input.name) ?? err;
    }
    if (!row) throw new Error("account insert returned no row");
    const opened = row;
    await this.withLock(id, () => this.refresh(this.openLive(opened), true));
    this.o.log.info({ accountId: id, wallet: v.walletAddress, approvalsOk: v.approvalsOk }, "account created");
    return { accountId: id };
  }

  async updateCredentials(p: CommandPayload<"account.updateCredentials">): Promise<{ accountId: string }> {
    const { input } = p;
    const row = await liveRow(this.db, p.accountId);
    if (row.walletAddress.toLowerCase() !== input.walletAddress.trim().toLowerCase())
      throw validation(ACCOUNT_MESSAGES.walletImmutableShort);
    await ensureNameFree(this.db, input.name, row.id);
    const box = requireBox(this.o.box);
    const v = await this.o.verifications.take(p.verificationId, input, row.id);
    return this.withLock(row.id, async () => {
      const now = new Date(this.now());
      let next: AccountRow | undefined;
      try {
        [next] = await this.db
          .update(s.accounts)
          .set({
            name: input.name,
            signerAddress: v.signerAddress,
            secrets: this.sealInput(box, row.id, input, v.clobCreds),
            secretsMask: { privateKey: maskSecret(input.privateKey), relayerApiKey: maskSecret(input.relayerApiKey) },
            approvalsOk: v.approvalsOk,
            realCashMicros: v.cash,
            positionsValueMicros: v.positionsValue,
            lastSyncedAt: now,
            updatedAt: now,
          })
          .where(and(eq(s.accounts.id, row.id), isNull(s.accounts.deletedAt)))
          .returning();
      } catch (err) {
        throw uniqueViolation(err, input.name) ?? err;
      }
      if (!next) throw notFound("Account");
      // New keys: a fresh handle and heartbeat chain (the heartbeat id belongs to the API key).
      const prev = this.live.get(row.id);
      if (prev) await this.closeLive(prev);
      const l = this.openLive(next);
      if (prev) {
        l.lastStatus = prev.lastStatus;
        l.lastSignature = prev.lastSignature;
      }
      l.lastApprovalsAt = this.now();
      await this.refresh(l, true);
      this.o.log.info({ accountId: row.id }, "account credentials updated");
      return { accountId: row.id };
    });
  }

  async setupApprovals(p: CommandPayload<"account.setupApprovals">): Promise<{ accountId: string }> {
    const row = await liveRow(this.db, p.accountId);
    return this.withLock(row.id, async () => {
      const l = this.liveOf(row);
      const [current] = await loadAccounts(this.db, [row.id]);
      if (!current) throw notFound("Account");
      if (current.status === "error" || !l.handle) {
        throw new ApiError("ACCOUNT_NOT_TRADABLE", ACCOUNT_MESSAGES.updateCredentialsFirst);
      }
      if (current.kind !== "live" || current.approvalsOk) return { accountId: row.id };
      try {
        const handle = l.handle;
        await serial(this.relayerLocks, row.id, () => this.o.venue.setupApprovals(handle));
      } catch (err) {
        throw new ApiError("EXCHANGE_ERROR", relayerErrorText(err));
      }
      let ok = true;
      try {
        ok = (await this.o.venue.approvals(l.handle)).ok;
      } catch (err) {
        // The batch is confirmed; a failed re-read is retried by the next sync.
        this.o.log.warn({ accountId: row.id, err: errText(err) }, "approvals re-read failed after setup");
      }
      l.lastApprovalsAt = this.now();
      await this.db
        .update(s.accounts)
        .set({ approvalsOk: ok, updatedAt: new Date(this.now()) })
        .where(eq(s.accounts.id, row.id));
      await this.refresh(l, true);
      this.o.log.info({ accountId: row.id, approvalsOk: ok }, "trading approvals set up");
      return { accountId: row.id };
    });
  }

  async rename(p: CommandPayload<"account.rename">): Promise<{ accountId: string }> {
    const row = await accountRow(this.db, p.accountId);
    const name = p.name.trim();
    await ensureNameFree(this.db, name, row.id);
    return this.withLock(row.id, async () => {
      // A delete that held the lock has closed the account: refuse before writing (the rejection has no effect).
      const l = this.liveOf(row);
      let updated: unknown[];
      try {
        updated = await this.db
          .update(s.accounts)
          .set({ name, updatedAt: new Date(this.now()) })
          .where(and(eq(s.accounts.id, row.id), isNull(s.accounts.deletedAt)))
          .returning({ id: s.accounts.id });
      } catch (err) {
        throw uniqueViolation(err, name) ?? err;
      }
      if (updated.length === 0) throw notFound("Account");
      l.name = name;
      await this.refresh(l, true);
      return { accountId: row.id };
    });
  }

  async sync(p: CommandPayload<"account.sync">): Promise<{ accountId: string }> {
    const row = await accountRow(this.db, p.accountId);
    await this.withLock(row.id, () => this.syncLive(this.liveOf(row), true));
    return { accountId: row.id };
  }

  async delete(p: CommandPayload<"account.delete">): Promise<{ accountId: string }> {
    const row = await accountRow(this.db, p.accountId);
    return this.withLock(row.id, async () => {
      const [bots] = await this.db
        .select({ n: sql<number>`count(*)::int` })
        .from(s.bots)
        .where(and(eq(s.bots.accountId, row.id), eq(s.bots.archived, false)));
      if ((bots?.n ?? 0) > 0) throw new ApiError("ACCOUNT_IN_USE", ACCOUNT_MESSAGES.inUse);
      // The table can be behind the engine's memory: the core refuses while it has a bot, and takes no new one after.
      const restore = this.trading?.retire ? this.trading.retire(row.id) : () => {};
      if (!restore) throw new ApiError("ACCOUNT_IN_USE", ACCOUNT_MESSAGES.inUse);
      const now = new Date(this.now());
      let deleted: AccountRow | undefined;
      try {
        if (row.kind === "paper") await this.paper.closeWallet(row);
        // Soft delete, the secrets are wiped; name and addresses stay for history.
        [deleted] = await this.db
          .update(s.accounts)
          .set({ secrets: null, deletedAt: now, updatedAt: now })
          .where(and(eq(s.accounts.id, row.id), isNull(s.accounts.deletedAt)))
          .returning();
      } catch (err) {
        restore();
        throw err;
      }
      const l = this.live.get(row.id);
      this.live.delete(row.id);
      if (l) await this.closeLive(l);
      await this.o.redis.del(KEYS.unattributed(row.id));
      if (deleted)
        await this.o.events.publish(`account:${row.id}`, {
          type: "account",
          account: toAccount(deleted, NO_AGGREGATES),
        });
      this.o.log.info({ accountId: row.id }, "account deleted");
      return { accountId: row.id };
    });
  }
}

/** Runs `fn` after the previous task queued under `key` (whatever its outcome). */
function serial<T>(locks: Map<string, Promise<unknown>>, key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return run;
}
