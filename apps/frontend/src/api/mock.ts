import type {
  Account,
  AccountCredentialsInput,
  ActivityItem,
  AggregatedEquityPoint,
  ApiErrorCode,
  AstraApi,
  Bot,
  BotAction,
  BotGroup,
  BotLog,
  BotMarker,
  BotRisk,
  BotSettingsInput,
  ConnectionProgress,
  ConnectionStep,
  CreateBotInput,
  Dec,
  EquityPoint,
  GroupParam,
  KillSwitchConfirmOpts,
  ActionNotAllowedDetails,
  KillSwitchResult,
  LiveAccount,
  Market,
  Page,
  PaperAccount,
  PaperLedgerEntry,
  Period,
  PeriodMetrics,
  RoiPoint,
  Scope,
  StopMode,
  StrategyManifest,
  StrategySummary,
  TestConnectionResult,
  WalletType,
} from "@astra/shared";
import {
  ACCOUNT_STATUS_LABELS,
  AccountCredentialsInputSchema,
  ACTIVE_BOT_STATUSES,
  AmountInputSchema,
  API_PREFIX,
  ApiError,
  BotRiskSchema,
  buildParamsSchema,
  buildPath,
  logMatchesSearch,
  tradeMatchesKind,
  cmpDec,
  CreateBotInputSchema,
  DefaultRiskSchema,
  describeSchedule,
  fromDec,
  getActionAvailability,
  GROUP_MOVE_MAX,
  GroupNameSchema,
  GROUPS_MAX,
  isDec,
  isStopLossBreached,
  PAGE_LIMIT_DEFAULT,
  PAGE_LIMIT_MAX,
  PAPER_ACCOUNTS_MAX,
  PAPER_LEDGER_LIMIT_DEFAULT,
  PAPER_LEDGER_LIMIT_MAX,
  paperAmountError,
  PERIOD_MS,
  PRIVATE_KEY_RE,
  ratio,
  normalizeSchedule,
  ROUTES,
  sameSchedule,
  sortGroups,
  STATUS_REASONS,
  toDec,
  plural,
} from "@astra/shared";
import { config } from "@/app/config";
import { ensureMockReady } from "@/mock";
import { fakeSignerAddress, maskSecret } from "@/mock/crypto";
import { db, flushNow, logsOf, markDirty } from "@/mock/db";
import { capitalAt, drawdownOf, emptyMetrics, pnlAt, tradesSummary, unallocatedCash } from "@/mock/metrics";
import {
  accountStatusText,
  addLedger,
  addRealCash,
  addLog,
  beginStop,
  cancelAllOrders,
  cancelOrder,
  closePositionAtMarket,
  dataOf,
  findAccount,
  findBot,
  findStrategy,
  flushTouched,
  isAccountTradable,
  isOpenOrder,
  newId,
  notify,
  now,
  openOrdersOf,
  openPositionsOf,
  ordersNewestFirst,
  pauseBot,
  positionsNewestFirst,
  publishSystem,
  pushEquity,
  refreshAccount,
  refreshBot,
  reservedCash,
  restoreAccountOp,
  resumeBot,
  rng,
  setStatus,
  startBot,
  touchAccount,
  touchBot,
} from "@/mock/ops";
import { cents, fmtUsd, HOUR, iso, micro, MIN, ms, SEC } from "@/mock/util";
import { publish } from "@/realtime/mock";
import { useDevToolsStore } from "@/stores/devtools";

/*
 * Mock implementation of the Astra API on top of the in-browser simulator (`@/mock`).
 * Every call waits for the mock backend, simulates network latency and returns deep copies.
 * Mutations honour the "Fail next action" developer toggle and publish realtime events before
 * resolving, so the UI sees the change through both the response and the event stream.
 * Money is `Dec` on the wire and bigint micro-units inside (see `@/mock/metrics`).
 */

const SIMULATED_FAILURE = "Simulated failure (Developer tools)";

/* ================================================================ plumbing */

const sleep = (msv: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, msv));
const latency = (): number => rng.int(config.mock.latencyMs[0], config.mock.latencyMs[1]);

async function query<T>(fn: () => T): Promise<T> {
  await ensureMockReady();
  await sleep(latency());
  return structuredClone(fn());
}

interface MutateOptions {
  /** Toast text when "Fail next action" is armed. */
  failMessage?: string;
  /** Custom latency (ms) instead of the default network delay. */
  latencyMs?: number;
}

/** Consumes the "Fail next action" toggle. */
function consumeFailNext(): boolean {
  const dev = useDevToolsStore.getState();
  if (!dev.failNextAction) return false;
  dev.setFailNextAction(false);
  return true;
}

async function mutate<T>(fn: () => T, opts: MutateOptions = {}): Promise<T> {
  await ensureMockReady();
  const wait = opts.latencyMs ?? latency();
  if (consumeFailNext()) {
    await sleep(wait);
    throw new ApiError("EXCHANGE_ERROR", opts.failMessage ?? SIMULATED_FAILURE);
  }
  await sleep(wait);
  const result = fn();
  flushTouched();
  // Persist user actions right away so a reload straight after an action doesn't lose it.
  await flushNow();
  return structuredClone(result);
}

interface IdempotencyEntry {
  fingerprint: string;
  result: Promise<unknown>;
}

/** Idempotency-Key → first response. In memory only: a reload forgets the keys. */
const idempotency = new Map<string, IdempotencyEntry>();

/**
 * Runs a money mutation once per idempotency key: a retry with the same key and payload gets the
 * first response (even while it is still in flight); a different payload is a conflict. Failed
 * attempts are forgotten, so the dialog can retry with the same key.
 */
function idempotent<T>(key: string, payload: unknown, run: () => Promise<T>): Promise<T> {
  const fingerprint = JSON.stringify(payload);
  const hit = idempotency.get(key);
  if (hit) {
    if (hit.fingerprint !== fingerprint) {
      return Promise.reject(new ApiError("IDEMPOTENCY_CONFLICT", "This request was already sent with different data"));
    }
    return hit.result.then((r) => structuredClone(r as T));
  }
  const result = run();
  idempotency.set(key, { fingerprint, result });
  result.catch(() => idempotency.delete(key));
  return result.then((r) => structuredClone(r));
}

const notFound = (what: string): ApiError => new ApiError("NOT_FOUND", `${what} not found`);
const invalid = (message: string): ApiError => new ApiError("VALIDATION", message);
const notAllowed = (reason: string): ApiError =>
  new ApiError("ACTION_NOT_ALLOWED", reason, { reason } satisfies ActionNotAllowedDetails);

function firstIssue(
  error: { issues: { message: string; path: PropertyKey[] }[] },
  labels?: Record<string, string>,
): string {
  const issue = error.issues[0];
  if (!issue) return "Invalid input";
  const key = issue.path[0];
  const label = typeof key === "string" && labels ? labels[key] : undefined;
  return label ? `${label}: ${issue.message}` : issue.message;
}

const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();
const bigMax = (a: bigint, b: bigint): bigint => (a > b ? a : b);

function isTimezone(tz: string): boolean {
  if (!tz.trim()) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/* ================================================================ pagination */

/** Cursor = base64url(JSON [ts, id]) of the last item of the previous page. */
function encodeCursor(ts: string, id: string): string {
  return btoa(JSON.stringify([ts, id]))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeCursor(cursor: string): { ts: string; id: string } {
  try {
    const b64 = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const parsed: unknown = JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)));
    if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
      return { ts: parsed[0], id: parsed[1] };
    }
  } catch {
    // fall through
  }
  throw invalid("Invalid cursor");
}

function pageLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return PAGE_LIMIT_DEFAULT;
  return Math.min(PAGE_LIMIT_MAX, Math.max(1, Math.floor(limit)));
}

/** Pages a newest-first list: items strictly after the cursor, `limit` of them. */
function paginate<T extends { id: string }>(
  newestFirst: readonly T[],
  tsOf: (x: T) => string,
  cursor: string | undefined,
  limit: number | undefined,
): Page<T> {
  let from = 0;
  if (cursor) {
    const c = decodeCursor(cursor);
    const at = newestFirst.findIndex((x) => x.id === c.id);
    if (at >= 0) from = at + 1;
    else {
      // The cursor item is gone (log rotation): continue with everything older than it.
      const t = ms(c.ts);
      from = newestFirst.findIndex((x) => ms(tsOf(x)) < t);
      if (from < 0) from = newestFirst.length;
    }
  }
  const n = pageLimit(limit);
  const items = newestFirst.slice(from, from + n);
  const last = items[items.length - 1];
  const nextCursor = last && from + n < newestFirst.length ? encodeCursor(tsOf(last), last.id) : null;
  return { items, nextCursor, total: newestFirst.length };
}

/** Newest first by timestamp; equal timestamps keep the reverse insertion order. */
function newestFirst<T>(list: readonly T[], tsOf: (x: T) => string): T[] {
  return list
    .map((x, i) => ({ x, i, t: ms(tsOf(x)) }))
    .sort((a, b) => b.t - a.t || b.i - a.i)
    .map((e) => e.x);
}

function periodStart(period: Period, t: number): number {
  return period === "all" ? Number.NEGATIVE_INFINITY : t - PERIOD_MS[period];
}

const inPeriod = (ts: string, period: Period | undefined, t: number): boolean =>
  !period || ms(ts) >= periodStart(period, t);

/* ================================================================ lookups */

function getBot(id: string): Bot {
  const bot = findBot(id);
  if (!bot) throw notFound("Bot");
  refreshBot(bot);
  return bot;
}

function getAccount(id: string, allowDeleted = false): Account {
  const a = findAccount(id);
  if (!a || (a.deleted && !allowDeleted)) throw notFound("Account");
  return a;
}

/** Credentials and approvals exist only on live accounts. */
function getLiveAccount(id: string): LiveAccount {
  const a = getAccount(id);
  if (a.kind !== "live") throw notAllowed("Paper accounts have no wallet credentials or approvals");
  return a;
}

/** Virtual deposits / withdrawals exist only on paper accounts. */
function getPaperAccount(id: string): PaperAccount {
  const a = getAccount(id);
  if (a.kind !== "paper") throw notAllowed("Only paper accounts support virtual deposits and withdrawals");
  return a;
}

function getStrategy(id: string): StrategyManifest {
  const s = findStrategy(id);
  if (!s) throw notFound("Strategy");
  return s;
}

interface EnsureOpts extends KillSwitchConfirmOpts {
  market?: Market;
}

/** Error code of an unavailable action, by the reason `getActionAvailability` gave. */
function unavailableCode(reason: string, stopLossBreached: boolean): ApiErrorCode {
  if (stopLossBreached && reason.startsWith("Stop-loss")) return "STOP_LOSS_BREACHED";
  if (reason.startsWith("Waiting for redemption")) return "PENDING_REDEMPTION";
  if (reason.startsWith("Account is in ")) return "ACCOUNT_NOT_TRADABLE";
  return "ACTION_NOT_ALLOWED";
}

/** Throws unless the action matrix + extra conditions allow the action. */
function ensureAllowed(action: BotAction, bot: Bot, opts: EnsureOpts = {}): void {
  refreshBot(bot);
  const stopLossBreached = isStopLossBreached(bot);
  const availability = getActionAvailability(
    action,
    {
      bot,
      account: findAccount(bot.accountId),
      openPositions: openPositionsOf(bot.id).length,
      stopLossBreached,
      market: opts.market,
    },
    !!db().system.killSwitch,
  );
  if (!availability.enabled) {
    const reason = availability.reason ?? "Action not available";
    throw new ApiError(unavailableCode(reason, stopLossBreached), reason, { reason } satisfies ActionNotAllowedDetails);
  }
  if (availability.needsKillSwitchConfirm && !opts.confirmKillSwitch) {
    throw new ApiError("KILL_SWITCH_CONFIRM_REQUIRED", "Kill switch is active — confirm to start the bot anyway");
  }
}

/* ================================================================ auth */

const auth: AstraApi["auth"] = {
  async login(username, password, timezone) {
    await ensureMockReady();
    await sleep(latency());
    if (username.trim() !== config.auth.username || password !== config.auth.password) {
      throw new ApiError("UNAUTHORIZED", "Invalid username or password");
    }
    const d = db();
    d.session = { username: username.trim() };
    if (isTimezone(timezone) && d.system.timezone !== timezone) {
      d.system.timezone = timezone;
      publishSystem();
    }
    markDirty();
    await flushNow();
    return { ...d.session };
  },

  async logout() {
    await ensureMockReady();
    await sleep(latency());
    db().session = null;
    markDirty();
    await flushNow();
  },

  me: () => query(() => db().session),
};

/* ================================================================ accounts */

interface Verification {
  fingerprint: string;
  accountId?: string;
  walletType: WalletType;
  signerAddress: string;
  cash: Dec;
  positionsValue: Dec;
  approvalsOk: boolean;
}

/** verificationId → what the connection test established (single use). */
const verifications = new Map<string, Verification>();

const fingerprintOf = (input: AccountCredentialsInput): string =>
  JSON.stringify([input.walletAddress.trim().toLowerCase(), input.privateKey.trim(), input.relayerApiKey.trim()]);

const shortAddr = (a: string): string => `${a.slice(0, 6)}…${a.slice(-4)}`;

function parseCredentials(input: AccountCredentialsInput): AccountCredentialsInput {
  const r = AccountCredentialsInputSchema.safeParse(input);
  if (!r.success) throw invalid(firstIssue(r.error));
  return r.data;
}

function walletOwner(wallet: string, excludeId?: string): Account | undefined {
  return db().accounts.find(
    (a) =>
      !a.deleted &&
      a.id !== excludeId &&
      a.kind === "live" &&
      a.walletAddress.toLowerCase() === wallet.trim().toLowerCase(),
  );
}

function ensureAccountNameFree(name: string, excludeId?: string): void {
  const clash = db().accounts.find((a) => !a.deleted && a.id !== excludeId && sameName(a.name, name));
  if (clash) throw new ApiError("NAME_TAKEN", `An account named “${clash.name}” already exists`);
}

function takeVerification(input: AccountCredentialsInput, verificationId: string, accountId?: string): Verification {
  const v = verifications.get(verificationId);
  if (!v || v.fingerprint !== fingerprintOf(input) || v.accountId !== accountId) {
    throw new ApiError("VERIFICATION_EXPIRED", "Test the connection again before saving");
  }
  verifications.delete(verificationId);
  return v;
}

const accounts: AstraApi["accounts"] = {
  list: () =>
    query(() => {
      const list = db().accounts.filter((a) => !a.deleted);
      for (const a of list) refreshAccount(a);
      return list;
    }),

  get: (id) =>
    query(() => {
      const a = getAccount(id, true);
      refreshAccount(a);
      return a;
    }),

  isNameAvailable: (name, excludeId) =>
    query(() => !db().accounts.some((a) => !a.deleted && a.id !== excludeId && sameName(a.name, name))),

  async testConnection(input, onProgress, opts) {
    await ensureMockReady();
    const creds = parseCredentials(input);
    const accountId = opts?.accountId;
    const existing = accountId ? getLiveAccount(accountId) : undefined;
    const key = creds.privateKey.trim();
    const lowerKey = key.toLowerCase();
    const failNext = consumeFailNext();

    const progress = (step: ConnectionStep, state: ConnectionProgress["state"], message?: string) =>
      onProgress(message === undefined ? { step, state } : { step, state, message });
    const run = async (step: ConnectionStep) => {
      progress(step, "running");
      await sleep(rng.int(400, 700));
    };
    const fail = (step: ConnectionStep, error: string): TestConnectionResult => {
      progress(step, "error", error);
      return { ok: false, failedStep: step, error };
    };

    // 1. signer
    await run("signer");
    const isMockKey = lowerKey.startsWith("nowallet") || lowerKey.startsWith("noapprove");
    if (lowerKey.startsWith("bad") || creds.relayerApiKey.trim().toLowerCase().startsWith("bad")) {
      return fail("signer", "Invalid private key");
    }
    if (!isMockKey && !PRIVATE_KEY_RE.test(key)) return fail("signer", "Invalid private key");
    const signerAddress = fakeSignerAddress(key);
    progress("signer", "ok", `Signer ${shortAddr(signerAddress)}`);

    // 2. wallet
    await run("wallet");
    if (lowerKey.startsWith("nowallet")) return fail("wallet", "This signer does not control the wallet");
    if (existing && existing.walletAddress.toLowerCase() !== creds.walletAddress.toLowerCase()) {
      return fail("wallet", "The wallet address of an existing account can't be changed — add a new account instead");
    }
    const owner = walletOwner(creds.walletAddress, accountId);
    if (owner) return fail("wallet", `This wallet is already connected as “${owner.name}”`);
    const walletType: WalletType = existing?.walletType ?? "DEPOSIT_WALLET";
    progress("wallet", "ok", `Deposit wallet ${shortAddr(creds.walletAddress)}`);

    // 3. CLOB
    await run("clob");
    if (failNext) return fail("clob", SIMULATED_FAILURE);
    if (existing) refreshAccount(existing);
    const cash: Dec = existing ? existing.realCash : toDec(cents(micro(rng.range(150, 2500))));
    const positionsValue: Dec = existing ? existing.positionsValue : "0";
    progress("clob", "ok", `Cash ${fmtUsd(cash)}`);

    // 4. relayer
    await run("relayer");
    progress("relayer", "ok", "Relayer API key accepted");

    // 5. approvals
    await run("approvals");
    const approvalsOk = !lowerKey.startsWith("noapprove");
    if (approvalsOk) progress("approvals", "ok", "USDC and CTF approvals are set");
    else progress("approvals", "warning", "Trading approvals are not set up — they can be set up after saving");

    const verificationId = newId("ver");
    const v: Verification = {
      fingerprint: fingerprintOf(creds),
      walletType,
      signerAddress,
      cash,
      positionsValue,
      approvalsOk,
    };
    if (accountId) v.accountId = accountId;
    verifications.set(verificationId, v);
    return {
      ok: true,
      verificationId,
      walletAddress: creds.walletAddress,
      walletType,
      signerAddress,
      cash,
      positionsValue,
      approvalsOk,
    };
  },

  create: (input, verificationId) =>
    mutate(() => {
      const creds = parseCredentials(input);
      ensureAccountNameFree(creds.name);
      const owner = walletOwner(creds.walletAddress);
      if (owner) throw invalid(`This wallet is already connected as “${owner.name}”`);
      const v = takeVerification(creds, verificationId);
      const t = iso(now());
      const account: LiveAccount = {
        id: newId("acc"),
        kind: "live",
        name: creds.name,
        platform: creds.platform,
        walletAddress: creds.walletAddress,
        walletType: v.walletType,
        signerAddress: v.signerAddress,
        credentialsMasked: { privateKey: maskSecret(creds.privateKey), relayerApiKey: maskSecret(creds.relayerApiKey) },
        approvalsOk: v.approvalsOk,
        status: "connected",
        realCash: v.cash,
        positionsValue: "0",
        realCashEffective: v.cash,
        unallocated: v.cash,
        lastSyncedAt: t,
        createdAt: t,
      };
      db().accounts.push(account);
      refreshAccount(account);
      touchAccount(account.id, true);
      return account;
    }),

  updateCredentials: (id, input, verificationId) =>
    mutate(() => {
      const a = getLiveAccount(id);
      const creds = parseCredentials(input);
      if (a.walletAddress.toLowerCase() !== creds.walletAddress.toLowerCase()) {
        throw invalid("The wallet address of an existing account can't be changed");
      }
      ensureAccountNameFree(creds.name, id);
      const v = takeVerification(creds, verificationId, id);
      a.name = creds.name;
      a.signerAddress = v.signerAddress;
      a.credentialsMasked = {
        privateKey: maskSecret(creds.privateKey),
        relayerApiKey: maskSecret(creds.relayerApiKey),
      };
      a.approvalsOk = v.approvalsOk;
      if (db().sim.accountErrors[a.id]) restoreAccountOp(a);
      a.lastSyncedAt = iso(now());
      refreshAccount(a);
      touchAccount(a.id, true);
      return a;
    }),

  setupApprovals: (id) =>
    mutate(
      () => {
        const a = getLiveAccount(id);
        if (a.status === "error") throw new ApiError("ACCOUNT_NOT_TRADABLE", "Update the account credentials first");
        if (!a.approvalsOk) {
          a.approvalsOk = true;
          a.lastSyncedAt = iso(now());
          refreshAccount(a);
          touchAccount(a.id, true);
        }
        return a;
      },
      { failMessage: "Relayer transaction failed", latencyMs: rng.int(4500, 5500) },
    ),

  rename: (id, name) =>
    mutate(() => {
      const a = getAccount(id);
      const next = name.trim();
      if (!next) throw invalid("Name is required");
      if (next.length > 40) throw invalid("Name must be at most 40 characters");
      ensureAccountNameFree(next, id);
      a.name = next;
      touchAccount(a.id, true);
      return a;
    }),

  sync: (id) =>
    mutate(() => {
      const a = getAccount(id);
      const err = db().sim.accountErrors[a.id];
      if (err) throw new ApiError("ACCOUNT_NOT_TRADABLE", `Sync failed: ${err}`);
      a.lastSyncedAt = iso(now());
      refreshAccount(a);
      touchAccount(a.id, true);
      return a;
    }),

  delete: (id) =>
    mutate(() => {
      const a = getAccount(id);
      if (db().bots.some((b) => b.accountId === a.id && !b.archived)) {
        throw new ApiError("ACCOUNT_IN_USE", "Archive all bots of this account before deleting it");
      }
      a.deleted = true;
      touchAccount(a.id, true);
    }),

  unattributedPositions: (id) =>
    query(() => {
      getAccount(id, true);
      return db()
        .unattributed.filter((p) => p.accountId === id)
        .sort((x, y) => ms(y.openedAt) - ms(x.openedAt));
    }),
};

/* ================================================================ paper accounts */

function paperAmount(amount: string, what: "initial" | "transfer"): bigint {
  const parsed = AmountInputSchema.safeParse(amount);
  if (!parsed.success) throw invalid(firstIssue(parsed.error));
  const err = paperAmountError(parsed.data, what);
  if (err) throw invalid(err);
  return fromDec(parsed.data);
}

function addPaperLedger(accountId: string, kind: PaperLedgerEntry["kind"], amount: bigint): void {
  const d = db();
  const list = (d.paperLedger[accountId] ??= []);
  list.push({ id: newId("pld"), kind, amount: toDec(kind === "withdraw" ? -amount : amount), ts: iso(now()) });
}

const paperAccounts: AstraApi["paperAccounts"] = {
  create: (input, { idempotencyKey }) =>
    idempotent(idempotencyKey, ["paper.create", input], () =>
      mutate(() => {
        if (db().system.paperEnabled === false) throw notAllowed("Paper trading is turned off");
        const name = input.name.trim();
        if (!name) throw invalid("Name is required");
        if (name.length > 40) throw invalid("Name must be at most 40 characters");
        ensureAccountNameFree(name);
        if (db().accounts.filter((a) => a.kind === "paper" && !a.deleted).length >= PAPER_ACCOUNTS_MAX) {
          throw notAllowed(`At most ${PAPER_ACCOUNTS_MAX} paper accounts`);
        }
        const amount = paperAmount(input.initialBalance, "initial");
        const t = iso(now());
        const cash = toDec(amount);
        const account: PaperAccount = {
          id: newId("acc"),
          kind: "paper",
          name,
          platform: "polymarket",
          status: "connected",
          realCash: cash,
          realCashEffective: cash,
          unallocated: cash,
          positionsValue: "0",
          deposited: cash,
          withdrawn: "0",
          lastSyncedAt: t,
          createdAt: t,
        };
        db().accounts.push(account);
        addPaperLedger(account.id, "init", amount);
        refreshAccount(account);
        touchAccount(account.id, true);
        return account as Account;
      }),
    ),

  deposit: (id, input, { idempotencyKey }) =>
    idempotent(idempotencyKey, ["paper.deposit", id, input], () =>
      mutate(() => {
        const a = getPaperAccount(id);
        const amount = paperAmount(input.amount, "transfer");
        addRealCash(a, amount);
        a.deposited = toDec(fromDec(a.deposited) + amount);
        addPaperLedger(a.id, "deposit", amount);
        refreshAccount(a);
        touchAccount(a.id, true);
        return a as Account;
      }),
    ),

  withdraw: (id, input, { idempotencyKey }) =>
    idempotent(idempotencyKey, ["paper.withdraw", id, input], () =>
      mutate(() => {
        const a = getPaperAccount(id);
        const amount = paperAmount(input.amount, "transfer");
        refreshAccount(a);
        if (amount > fromDec(a.unallocated)) {
          throw new ApiError("INSUFFICIENT_UNALLOCATED", "Only unallocated funds can be withdrawn");
        }
        addRealCash(a, -amount);
        a.withdrawn = toDec(fromDec(a.withdrawn) + amount);
        addPaperLedger(a.id, "withdraw", amount);
        refreshAccount(a);
        touchAccount(a.id, true);
        return a as Account;
      }),
    ),

  ledger: (id, cursor, limit) =>
    query(() => {
      const a = getAccount(id, true);
      if (a.kind !== "paper") throw notFound("Paper account");
      const n = Math.min(PAPER_LEDGER_LIMIT_MAX, Math.max(1, limit ?? PAPER_LEDGER_LIMIT_DEFAULT));
      return paginate(
        newestFirst(db().paperLedger[id] ?? [], (e) => e.ts),
        (e) => e.ts,
        cursor,
        n,
      );
    }),
};

/* ================================================================ strategies & markets */

/** Bots whose aggregates `scope` covers: live unless asked, never mixed. */
function botsOfScope(scope: Scope | undefined): Bot[] {
  const mode = scope ?? "live";
  return db().bots.filter((b) => b.mode === mode);
}

function strategySummary(s: StrategyManifest, scope?: Scope): StrategySummary {
  const bots = botsOfScope(scope).filter((b) => b.strategyId === s.id);
  let pnl = 0n;
  let peak = 0n;
  let active = 0;
  for (const b of bots) {
    refreshBot(b);
    pnl += fromDec(b.metrics.totalPnl);
    peak += fromDec(b.metrics.peakCapital);
    if (!b.archived && ACTIVE_BOT_STATUSES.includes(b.status)) active++;
  }
  return {
    strategy: s,
    activeBots: active,
    totalBots: bots.length,
    totalPnl: toDec(pnl),
    roi: toDec(ratio(pnl, peak)),
  };
}

const strategies: AstraApi["strategies"] = {
  list: (scope) => query(() => db().strategies.map((s) => strategySummary(s, scope))),
  get: (id, scope) => query(() => strategySummary(getStrategy(id), scope)),
};

/** A market matches an id either directly or through its series (bots select series ids). */
const matchesMarketId = (m: Market, ids: ReadonlySet<string>): boolean =>
  ids.has(m.id) || (m.seriesId !== undefined && ids.has(m.seriesId));

const markets: AstraApi["markets"] = {
  list: (q) =>
    query(() => {
      let list = db().markets;
      if (q?.ids) {
        const ids = new Set(q.ids);
        list = list.filter((m) => matchesMarketId(m, ids));
      }
      if (q?.strategyId) {
        const ids = new Set(getStrategy(q.strategyId).markets.map((m) => m.id));
        list = list.filter((m) => matchesMarketId(m, ids));
      }
      return list;
    }),
};

/* ================================================================ bots */

function marketTitle(s: StrategyManifest, id: string): string {
  return s.markets.find((m) => m.id === id)?.title ?? id;
}

function validateMarkets(s: StrategyManifest, marketIds: string[]): void {
  const { min, max } = s.marketSelection;
  const unique = new Set(marketIds);
  if (unique.size !== marketIds.length) throw invalid("Each market can be selected only once");
  if (marketIds.length < min) throw invalid(min === 1 ? "Select a market" : `Select at least ${min} markets`);
  if (marketIds.length > max) throw invalid(`Select at most ${plural(max, "market")}`);
  for (const id of marketIds) {
    if (!s.markets.some((m) => m.id === id)) throw invalid(`Market ${id} is not supported by ${s.name}`);
  }
}

function validateParams(s: StrategyManifest, params: Record<string, unknown>): Record<string, unknown> {
  const r = buildParamsSchema(s.params).safeParse(params);
  if (!r.success) throw invalid(firstIssue(r.error, Object.fromEntries(s.params.map((p) => [p.key, p.label]))));
  return r.data;
}

/**
 * `schedule`: `null` turns it off, absent keeps `current` (none on create); stored normalised and only
 * when set.
 */
function validateRisk(risk: BotRisk, current?: BotRisk["schedule"]): BotRisk {
  const r = BotRiskSchema.safeParse(risk);
  if (!r.success) throw invalid(firstIssue(r.error));
  const { schedule, ...rest } = r.data;
  const next =
    schedule === null ? undefined : schedule === undefined ? (current ?? undefined) : normalizeSchedule(schedule);
  return next ? { ...rest, schedule: next } : rest;
}

function ensureBotNameFree(name: string, excludeId?: string): void {
  const clash = db().bots.find((b) => b.id !== excludeId && sameName(b.name, name));
  if (clash) throw new ApiError("NAME_TAKEN", `A bot named “${clash.name}” already exists`);
}

function checkBotName(name: string): string {
  const n = name.trim();
  if (!n) throw invalid("Name is required");
  if (n.length > 48) throw invalid("Name must be at most 48 characters");
  return n;
}

/** Validates a positive `Dec` amount (`AmountInputSchema`) and parses it into micro-units. */
function checkAmount(amount: Dec): bigint {
  const r = AmountInputSchema.safeParse(amount);
  if (!r.success) throw invalid(firstIssue(r.error));
  return fromDec(r.data);
}

const paramText = (v: unknown): string =>
  v === undefined || v === null ? "—" : typeof v === "object" ? JSON.stringify(v) : String(v);

/** `"20"` → `20%`, usd → `$20.00` (percent strings are normalised, so `20.0` equals `20`). */
const limitText = (l: { type: "percent" | "usd"; value: string }): string =>
  l.type === "percent" ? `${isDec(l.value) ? toDec(fromDec(l.value)) : l.value}%` : fmtUsd(l.value);

function riskChanges(a: BotRisk, b: BotRisk): string[] {
  const out: string[] = [];
  const sl = ({ stopLoss: x }: BotRisk) =>
    x === null ? "off" : `${limitText(x)} (${x.action === "pause" ? "pause" : "stop & close"})`;
  const slA = sl(a);
  const slB = sl(b);
  if (slA !== slB) out.push(`stop-loss ${slA} → ${slB}`);
  if (cmpDec(a.maxOrderUsd, b.maxOrderUsd) !== 0)
    out.push(`max order ${fmtUsd(a.maxOrderUsd)} → ${fmtUsd(b.maxOrderUsd)}`);
  if (a.maxOpenPositions !== b.maxOpenPositions)
    out.push(`max open positions ${a.maxOpenPositions} → ${b.maxOpenPositions}`);
  const exA = limitText(a.maxExposurePerMarket);
  const exB = limitText(b.maxExposurePerMarket);
  if (exA !== exB) out.push(`max exposure per market ${exA} → ${exB}`);
  if (!sameSchedule(a.schedule, b.schedule)) {
    const text = (r: BotRisk) => (r.schedule ? describeSchedule(r.schedule) : "off");
    out.push(`trading schedule ${text(a)} → ${text(b)}`);
  }
  return out;
}

/** Keeps the min and max pnl point of ~`buckets` time buckets (plus the first and last point). */
function downsampleMinMax(points: EquityPoint[], buckets = 150): EquityPoint[] {
  if (points.length <= buckets * 2) return points;
  const pnl = points.map((p) => fromDec(p.equity) - fromDec(p.capital));
  const t0 = ms(points[0]!.ts);
  const span = Math.max(1, ms(points[points.length - 1]!.ts) - t0);
  const keep = new Set<number>([0, points.length - 1]);
  let bucket = -1;
  let lo = -1;
  let hi = -1;
  const close = () => {
    if (lo >= 0) keep.add(lo);
    if (hi >= 0) keep.add(hi);
  };
  points.forEach((p, i) => {
    const b = Math.min(buckets - 1, Math.floor(((ms(p.ts) - t0) / span) * buckets));
    if (b !== bucket) {
      close();
      bucket = b;
      lo = i;
      hi = i;
      return;
    }
    if (pnl[i]! < pnl[lo]!) lo = i;
    if (pnl[i]! > pnl[hi]!) hi = i;
  });
  close();
  return [...keep].sort((x, y) => x - y).map((i) => points[i]!);
}

/** Keeps the last point of each of ~`buckets` time buckets. */
function downsampleLast<T extends { ts: string }>(points: T[], buckets = 250): T[] {
  if (points.length <= buckets) return points;
  const t0 = ms(points[0]!.ts);
  const span = Math.max(1, ms(points[points.length - 1]!.ts) - t0);
  const out: T[] = [];
  let bucket = -1;
  for (const p of points) {
    const b = Math.min(buckets - 1, Math.floor(((ms(p.ts) - t0) / span) * buckets));
    if (b === bucket) out[out.length - 1] = p;
    else {
      out.push(p);
      bucket = b;
    }
  }
  return out;
}

/** Log filter shared by `logs` and the export (levels / categories / search / period). */
function filterLogs(
  logs: readonly BotLog[],
  q: { levels?: readonly string[]; categories?: readonly string[]; search?: string; period?: Period },
): BotLog[] {
  const t = now();
  const levels = q.levels?.length ? new Set(q.levels) : null;
  const categories = q.categories?.length ? new Set(q.categories) : null;
  const search = q.search;
  return logs.filter(
    (l) =>
      (!levels || levels.has(l.level)) &&
      (!categories || categories.has(l.category)) &&
      logMatchesSearch(l, search) &&
      inPeriod(l.ts, q.period, t),
  );
}

const bots: AstraApi["bots"] = {
  list: (opts) =>
    query(() => {
      const t = now();
      const list = db().bots.filter((b) => opts?.includeArchived || !b.archived);
      for (const b of list) refreshBot(b, t);
      return list;
    }),

  get: (id) => query(() => getBot(id)),

  isNameAvailable: (name, excludeId) =>
    query(() => !db().bots.some((b) => b.id !== excludeId && sameName(b.name, name))),

  create: (input: CreateBotInput, opts) =>
    idempotent(opts.idempotencyKey, ["bots.create", input, opts.start], () =>
      mutate(() => {
        const parsed = CreateBotInputSchema.safeParse(input);
        if (!parsed.success) throw invalid(firstIssue(parsed.error));
        const data = parsed.data;
        const account = getAccount(data.accountId);
        if (!isAccountTradable(account)) {
          throw new ApiError("ACCOUNT_NOT_TRADABLE", `Account is in ${ACCOUNT_STATUS_LABELS[account.status]} state`);
        }
        const s = getStrategy(data.strategyId);
        validateMarkets(s, data.marketIds);
        const params = validateParams(s, data.params);
        ensureBotNameFree(data.name);
        const budget = checkAmount(data.initialBudget);
        const free = bigMax(0n, unallocatedCash(db(), account));
        if (budget > free) {
          throw new ApiError("INSUFFICIENT_UNALLOCATED", `Budget exceeds unallocated balance (${fmtUsd(free)})`);
        }
        // "Create & start" while the kill switch is active needs `opts.confirmKillSwitch`; refuse
        // before anything is created so a rejected create leaves no half-made bot behind.
        if (opts.start && db().system.killSwitch && opts.confirmKillSwitch !== true) {
          throw new ApiError("KILL_SWITCH_CONFIRM_REQUIRED", "Kill switch is active — confirm to start the bot anyway");
        }

        // The mode follows the account; "Promote to live" records its paper source.
        if (account.kind === "paper" && db().system.paperEnabled === false)
          throw notAllowed("Paper trading is turned off");
        const source = data.promotedFrom ? findBot(data.promotedFrom) : undefined;
        if (data.promotedFrom && (!source || source.mode !== "paper" || account.kind !== "live")) {
          throw invalid("Only a paper bot can be promoted, and only to a live account");
        }
        // The group is owned by the api, so it stays outside the idempotency fingerprint (as in the backend).
        if (opts.groupId !== undefined && !findGroup(opts.groupId)) throw invalid("That group no longer exists");

        const t = now();
        const bot: Bot = {
          id: newId("bot"),
          name: data.name,
          accountId: account.id,
          strategyId: s.id,
          strategyVersion: s.version,
          mode: account.kind,
          ...(source ? { promotedFrom: { id: source.id, name: source.name } } : {}),
          marketIds: [...data.marketIds],
          params,
          risk: validateRisk(data.risk),
          status: "idle",
          archived: false,
          metrics: emptyMetrics(),
          createdAt: iso(t),
          runtimeSec: 0,
        };
        db().bots.push(bot);
        dataOf(bot.id);
        addLog(bot.id, "INFO", "SYSTEM", "Bot created", { strategyId: s.id, version: s.version });
        addLedger(bot, "initial", budget);
        pushEquity(bot, t);
        if (opts.start) {
          ensureAllowed("start", bot, { confirmKillSwitch: true });
          startBot(bot);
        }
        refreshBot(bot);
        touchAccount(account.id);
        if (opts.groupId !== undefined) {
          db().groupMembers[bot.id] = opts.groupId;
          groupsChanged();
        }
        return bot;
      }),
    ),

  start: (id, opts) =>
    mutate(() => {
      const bot = getBot(id);
      ensureAllowed("start", bot, { confirmKillSwitch: opts?.confirmKillSwitch });
      startBot(bot);
      return bot;
    }),

  pause: (id) =>
    mutate(() => {
      const bot = getBot(id);
      ensureAllowed("pause", bot);
      pauseBot(bot, "manual");
      return bot;
    }),

  resume: (id, opts) =>
    mutate(() => {
      const bot = getBot(id);
      ensureAllowed("resume", bot, { confirmKillSwitch: opts?.confirmKillSwitch });
      resumeBot(bot);
      return bot;
    }),

  stop: (id, mode: StopMode) =>
    mutate(() => {
      const bot = getBot(id);
      ensureAllowed("stop", bot);
      if (mode === "pause") {
        if (bot.status !== "paused") pauseBot(bot, "manual");
      } else {
        beginStop(bot, "manual", true);
      }
      return bot;
    }),

  rename: (id, name) =>
    mutate(() => {
      const bot = getBot(id);
      ensureAllowed("rename", bot);
      const next = checkBotName(name);
      if (next === bot.name) return bot;
      ensureBotNameFree(next, id);
      addLog(
        bot.id,
        "INFO",
        "CONFIG",
        `Bot renamed: “${bot.name}” → “${next}”`,
        { from: bot.name, to: next },
        now(),
        "config",
      );
      bot.name = next;
      touchBot(bot.id);
      return bot;
    }),

  updateSettings: (id, input: BotSettingsInput) =>
    mutate(() => {
      const bot = getBot(id);
      ensureAllowed("edit", bot);
      const s = getStrategy(bot.strategyId);
      validateMarkets(s, input.marketIds);
      const params = validateParams(s, input.params);
      const risk = validateRisk(input.risk, bot.risk.schedule);

      const paramDiffs: string[] = [];
      for (const key of new Set([...Object.keys(bot.params), ...Object.keys(params)])) {
        const a = bot.params[key];
        const b = params[key];
        if (JSON.stringify(a) !== JSON.stringify(b)) paramDiffs.push(`${key} ${paramText(a)} → ${paramText(b)}`);
      }
      const added = input.marketIds.filter((m) => !bot.marketIds.includes(m));
      const removed = bot.marketIds.filter((m) => !input.marketIds.includes(m));
      const riskDiffs = riskChanges(bot.risk, risk);

      if (paramDiffs.length) {
        addLog(
          bot.id,
          "INFO",
          "CONFIG",
          `Params changed: ${paramDiffs.join(", ")}`,
          { before: bot.params, after: params },
          now(),
          "config",
        );
      }
      if (added.length || removed.length) {
        const parts: string[] = [];
        if (added.length) parts.push(`added ${added.map((m) => marketTitle(s, m)).join(", ")}`);
        if (removed.length) parts.push(`removed ${removed.map((m) => marketTitle(s, m)).join(", ")}`);
        addLog(bot.id, "INFO", "CONFIG", `Markets changed: ${parts.join("; ")}`, { added, removed }, now(), "config");
      }
      if (riskDiffs.length) {
        addLog(
          bot.id,
          "INFO",
          "CONFIG",
          `Risk limits changed: ${riskDiffs.join(", ")}`,
          { before: bot.risk, after: risk },
          now(),
          "config",
        );
      }
      bot.params = params;
      bot.marketIds = [...input.marketIds];
      bot.risk = risk;
      touchBot(bot.id);
      return bot;
    }),

  topUp: (id, amount, opts) =>
    idempotent(opts.idempotencyKey, ["bots.topUp", id, amount], () =>
      mutate(() => {
        const bot = getBot(id);
        ensureAllowed("budget", bot);
        const value = checkAmount(amount);
        const account = getAccount(bot.accountId);
        const free = bigMax(0n, unallocatedCash(db(), account));
        if (value > free) {
          throw new ApiError("INSUFFICIENT_UNALLOCATED", `Amount exceeds unallocated balance (${fmtUsd(free)})`);
        }
        addLedger(bot, "top_up", value);
        refreshBot(bot);
        touchAccount(account.id);
        return bot;
      }),
    ),

  withdraw: (id, amount, opts) =>
    idempotent(opts.idempotencyKey, ["bots.withdraw", id, amount], () =>
      mutate(() => {
        const bot = getBot(id);
        ensureAllowed("budget", bot);
        const value = checkAmount(amount);
        const free = bigMax(0n, fromDec(bot.metrics.cash) - reservedCash(bot.id));
        if (value > free) throw new ApiError("INSUFFICIENT_FREE_CASH", `Amount exceeds free cash (${fmtUsd(free)})`);
        addLedger(bot, "withdraw", value);
        refreshBot(bot);
        touchAccount(bot.accountId);
        return bot;
      }),
    ),

  archive: (id, opts) =>
    idempotent(opts.idempotencyKey, ["bots.archive", id, opts.withdrawRemaining], () =>
      mutate(() => {
        const bot = getBot(id);
        ensureAllowed("archive", bot);
        if (reservedCash(bot.id) > 0n) throw notAllowed("Cancel open orders before archiving");
        const cash = fromDec(bot.metrics.cash);
        // An archived bot always has $0 cash.
        if (cash > 0n && !opts.withdrawRemaining) throw notAllowed("Withdraw the remaining cash before archiving");
        if (cash > 0n) addLedger(bot, "withdraw", cash);
        bot.archived = true;
        addLog(bot.id, "INFO", "SYSTEM", "Bot archived", {});
        refreshBot(bot);
        touchBot(bot.id);
        touchAccount(bot.accountId);
        return bot;
      }),
    ),

  unarchive: (id) =>
    mutate(() => {
      const bot = getBot(id);
      ensureAllowed("unarchive", bot);
      bot.archived = false;
      addLog(bot.id, "INFO", "SYSTEM", "Bot unarchived — stopped with $0 budget, top up to start it", {});
      setStatus(bot, "stopped", { reason: "manual" });
      touchAccount(bot.accountId);
      return bot;
    }),

  closePosition: (botId, positionId, opts) =>
    idempotent(opts.idempotencyKey, ["bots.closePosition", botId, positionId], () =>
      mutate(() => {
        const bot = getBot(botId);
        const p = dataOf(bot.id).positions.find((x) => x.id === positionId);
        if (!p) throw notFound("Position");
        if (p.status !== "open") throw notAllowed("Position is already closed");
        const m = db().markets.find((x) => x.id === p.marketId);
        ensureAllowed("closePosition", bot, { market: m });
        const order = closePositionAtMarket(
          bot,
          p,
          `Closing position manually: ${m?.title ?? p.marketId} — ${p.outcome}`,
        );
        if (!order || fromDec(order.filled) <= 0n) {
          throw new ApiError("EXCHANGE_ERROR", "Could not close the position — no liquidity");
        }
      }),
    ),

  cancelOrder: (botId, orderId) =>
    mutate(() => {
      const bot = getBot(botId);
      const o = dataOf(bot.id).orders.find((x) => x.id === orderId);
      if (!o) throw notFound("Order");
      if (!isOpenOrder(o)) throw notAllowed("Order is no longer open");
      ensureAllowed("cancelOrder", bot);
      cancelOrder(bot, o, "cancelled by user");
    }),

  positions: (id, q) =>
    query(() => {
      getBot(id);
      const list = positionsNewestFirst(id);
      return q?.status ? list.filter((p) => p.status === q.status) : list;
    }),

  orders: (id, q) =>
    query(() => {
      getBot(id);
      const statuses = q.statuses?.length ? new Set(q.statuses) : null;
      const list = ordersNewestFirst(id).filter(
        (o) => isOpenOrder(o) === (q.scope === "open") && (!statuses || statuses.has(o.status)),
      );
      return paginate(list, (o) => o.createdAt, q.cursor, q.limit);
    }),

  trades: (id, q) =>
    query(() => {
      getBot(id);
      const t = now();
      const list = newestFirst(dataOf(id).trades, (x) => x.ts).filter(
        (x) => inPeriod(x.ts, q.period, t) && tradeMatchesKind(x, q.kind),
      );
      // The summary covers every trade matching the query, not just the returned page.
      return { ...paginate(list, (x) => x.ts, q.cursor, q.limit), summary: tradesSummary(list) };
    }),

  logs: (id, q) =>
    query(() => {
      getBot(id);
      const list = filterLogs(
        newestFirst(logsOf(id), (l) => l.ts),
        q,
      );
      return paginate(list, (l) => l.ts, q.cursor, q.limit);
    }),

  ledger: (id) =>
    query(() => {
      getBot(id);
      return newestFirst(dataOf(id).ledger, (e) => e.ts);
    }),

  equity: (id, period) =>
    query(() => {
      getBot(id);
      const start = periodStart(period, now());
      const points = dataOf(id).equity.filter((p) => ms(p.ts) >= start);
      return period === "1h" ? points : downsampleMinMax(points);
    }),

  exportUrl: (id, kind, q) => API_PREFIX + buildPath(ROUTES["bots.exportUrl"].path, { id, kind }, { ...q }),
};

/* ================================================================ overview */

function overviewStep(period: Period, span: number): number {
  switch (period) {
    case "1h":
      return 20 * SEC;
    case "24h":
      return 5 * MIN;
    case "7d":
      return 30 * MIN;
    case "30d":
      return 2 * HOUR;
    default:
      return Math.max(5 * MIN, Math.ceil(span / 300));
  }
}

const isStatusReason = (v: unknown): v is BotMarker["reason"] & string =>
  typeof v === "string" && (STATUS_REASONS as readonly string[]).includes(v);

/** Chart marker of a log with a structured `event`; `null` when the log is not a marker. */
function markerOf(log: BotLog): BotMarker | null {
  if (!log.event) return null;
  const reason = log.context?.reason;
  // Every structured event is returned, like the server; the UI dedups stop_loss vs the pause / stop it triggers.
  const marker: BotMarker = { id: log.id, botId: log.botId, ts: log.ts, kind: log.event };
  if (isStatusReason(reason)) marker.reason = reason;
  const amount = log.context?.amount;
  if (isDec(amount)) marker.amount = amount;
  return marker;
}

const overview: AstraApi["overview"] = {
  equity: (period, scope, group) =>
    query(() => {
      const t = now();
      // Non-archived bots only, as the backend's overviewEquity.
      const all = botsOfScope(scope).filter((b) => !b.archived && inGroupParam(b.id, group));
      let start = periodStart(period, t);
      if (!Number.isFinite(start)) {
        start = t;
        for (const b of all) {
          const first = dataOf(b.id).equity[0];
          if (first) start = Math.min(start, ms(first.ts));
        }
      }
      const step = overviewStep(period, t - start);
      const series = all.map((b) => ({ points: dataOf(b.id).equity, i: -1 }));
      const out: AggregatedEquityPoint[] = [];
      for (let g = start; g < t; g += step) {
        let equity = 0n;
        let capital = 0n;
        for (const s of series) {
          while (s.i + 1 < s.points.length && ms(s.points[s.i + 1]!.ts) <= g) s.i++;
          const p = s.i >= 0 ? s.points[s.i] : undefined;
          if (p) {
            equity += fromDec(p.equity);
            capital += fromDec(p.capital);
          }
        }
        out.push({ ts: iso(g), equity: toDec(equity), capital: toDec(capital) });
      }
      let equity = 0n;
      let capital = 0n;
      for (const b of all) {
        refreshBot(b, t);
        equity += fromDec(b.metrics.equity);
        capital += fromDec(b.metrics.capital);
      }
      out.push({ ts: iso(t), equity: toDec(equity), capital: toDec(capital) });
      return out;
    }),

  activity: (q) =>
    query((): Page<ActivityItem> =>
      paginate(
        newestFirst(
          db().activity.filter((a) => (a.mode ?? "live") === (q?.scope ?? "live") && inGroupParam(a.botId, q?.group)),
          (a) => a.ts,
        ),
        (a) => a.ts,
        q?.cursor,
        q?.limit,
      ),
    ),

  markers: (q) =>
    query(() => {
      const t = now();
      const ids = q.botIds ? new Set(q.botIds) : null;
      const out: BotMarker[] = [];
      for (const b of botsOfScope(q.scope)) {
        if (ids && !ids.has(b.id)) continue;
        for (const log of logsOf(b.id)) {
          if (!inPeriod(log.ts, q.period, t)) continue;
          const marker = markerOf(log);
          if (marker) out.push(marker);
        }
      }
      return out.sort((a, b) => ms(a.ts) - ms(b.ts));
    }),
};

/* ================================================================ leaderboard */

const leaderboard: AstraApi["leaderboard"] = {
  periodMetrics: (period, scope) =>
    query(() => {
      const t = now();
      const start = periodStart(period, t);
      return botsOfScope(scope).map((b): PeriodMetrics => {
        refreshBot(b, t);
        const m = b.metrics;
        if (period === "all") {
          return {
            botId: b.id,
            pnl: m.totalPnl,
            roi: m.roi,
            maxDrawdownUsd: m.maxDrawdownUsd,
            maxDrawdownPct: m.maxDrawdownPct,
          };
        }
        const d = dataOf(b.id);
        const pnlStart = pnlAt(d.equity, start);
        const pnl = fromDec(m.totalPnl) - pnlStart;
        const points = d.equity.filter((p) => ms(p.ts) > start);
        const dd = drawdownOf(
          points,
          { equity: fromDec(m.equity), capital: fromDec(m.capital) },
          pnlStart,
          capitalAt(d.ledger, start).peak,
        );
        return {
          botId: b.id,
          pnl: toDec(pnl),
          roi: toDec(ratio(pnl, fromDec(m.peakCapital))),
          maxDrawdownUsd: toDec(dd.usd),
          maxDrawdownPct: toDec(dd.pct),
        };
      });
    }),

  roiSeries: (botIds, period, scope) =>
    query(() => {
      const t = now();
      const start = periodStart(period, t);
      const out: Record<string, RoiPoint[]> = {};
      for (const id of botIds) {
        const b = findBot(id);
        if (!b || b.mode !== (scope ?? "live")) continue;
        refreshBot(b, t);
        const d = dataOf(id);
        const pnlStart = Number.isFinite(start) ? pnlAt(d.equity, start) : 0n;
        const roiAt = (pnl: bigint, at: number): Dec => toDec(ratio(pnl - pnlStart, capitalAt(d.ledger, at).peak));
        const points: RoiPoint[] = [];
        const first = d.equity[0];
        if (Number.isFinite(start) && first && ms(first.ts) < start) points.push({ ts: iso(start), roi: "0" });
        for (const p of d.equity) {
          const at = ms(p.ts);
          if (at <= start) continue;
          points.push({ ts: p.ts, roi: roiAt(fromDec(p.equity) - fromDec(p.capital), at) });
        }
        const series = downsampleLast(points);
        series.push({ ts: iso(t), roi: roiAt(fromDec(b.metrics.totalPnl), t) });
        out[id] = series;
      }
      return out;
    }),
};

/* ================================================================ groups */

const findGroup = (id: string) => db().groups.find((g) => g.id === id);

function groupsView(only?: string): BotGroup[] {
  const d = db();
  const members = new Map<string, string[]>();
  for (const b of d.bots) {
    const g = d.groupMembers[b.id];
    if (g) members.set(g, [...(members.get(g) ?? []), b.id]);
  }
  const list = d.groups
    .filter((g) => only === undefined || g.id === only)
    .map((g): BotGroup => ({ ...g, botIds: members.get(g.id) ?? [] }));
  return sortGroups(list);
}

function groupName(name: string): string {
  const parsed = GroupNameSchema.safeParse(name);
  if (!parsed.success) throw invalid(firstIssue(parsed.error));
  return parsed.data;
}

function ensureGroupNameFree(name: string, except?: string): void {
  if (db().groups.some((g) => g.id !== except && sameName(g.name, name))) {
    throw new ApiError("NAME_TAKEN", `A group named “${name}” already exists`);
  }
}

/** Other tabs refetch on the payload-less event, as with the backend. */
function groupsChanged(): void {
  markDirty();
  publish("system", { type: "groups" });
}

/** Bots in the view `group` (`undefined` = every bot). */
function inGroupParam(botId: string, group: GroupParam | undefined): boolean {
  if (group === undefined) return true;
  const g = db().groupMembers[botId];
  return group === "none" ? g === undefined : g === group;
}

const groups: AstraApi["groups"] = {
  list: () => query(() => groupsView()),

  create: (name) =>
    mutate(() => {
      if (db().groups.length >= GROUPS_MAX) throw notAllowed(`You can have up to ${GROUPS_MAX} groups`);
      const next = groupName(name);
      ensureGroupNameFree(next);
      const g = { id: newId("grp"), name: next, createdAt: iso(now()) };
      db().groups.push(g);
      groupsChanged();
      return groupsView(g.id)[0]!;
    }),

  rename: (id, name) =>
    mutate(() => {
      const g = findGroup(id);
      if (!g) throw notFound("Group");
      const next = groupName(name);
      if (next === g.name) return groupsView(id)[0]!;
      ensureGroupNameFree(next, id);
      g.name = next;
      groupsChanged();
      return groupsView(id)[0]!;
    }),

  remove: (id) =>
    mutate(() => {
      const d = db();
      if (!findGroup(id)) throw notFound("Group");
      d.groups = d.groups.filter((g) => g.id !== id);
      for (const [botId, g] of Object.entries(d.groupMembers)) if (g === id) delete d.groupMembers[botId];
      groupsChanged();
    }),

  /** All or nothing: an unknown bot or group changes nothing. Archived bots move too. */
  move: (botIds, groupId) =>
    mutate(() => {
      const d = db();
      const ids = [...new Set(botIds)];
      if (ids.length === 0 || ids.length > GROUP_MOVE_MAX) throw invalid(`Move 1–${GROUP_MOVE_MAX} bots at a time`);
      if (groupId !== null && !findGroup(groupId)) throw notFound("Group");
      if (ids.some((id) => !findBot(id))) throw notFound("Bot");
      for (const id of ids) {
        if (groupId === null) delete d.groupMembers[id];
        else d.groupMembers[id] = groupId;
      }
      groupsChanged();
      return groupsView();
    }),
};

/* ================================================================ notifications */

const notifications: AstraApi["notifications"] = {
  list: () => query(() => newestFirst(db().notifications, (n) => n.ts)),

  markRead: (id) =>
    mutate(() => {
      const n = db().notifications.find((x) => x.id === id);
      if (!n) throw notFound("Notification");
      if (n.read) return;
      n.read = true;
      markDirty();
      publish("notifications", { type: "notification", notification: n });
    }),

  markAllRead: () =>
    mutate(() => {
      for (const n of db().notifications) {
        if (n.read) continue;
        n.read = true;
        publish("notifications", { type: "notification", notification: n });
      }
      markDirty();
    }),
};

/* ================================================================ system */

const system: AstraApi["system"] = {
  state: () => query(() => db().system),

  activateKillSwitch: ({ closePositions }) =>
    mutate((): KillSwitchResult => {
      const d = db();
      d.system.killSwitch = { activatedAt: iso(now()), closePositions };
      publishSystem();
      const result: KillSwitchResult = { paused: 0, stopped: 0, skipped: 0 };
      const skippedNames: string[] = [];
      const skip = (bot: Bot, message: string) => {
        addLog(bot.id, "WARN", "RISK", message, { reason: "kill_switch" });
        result.skipped++;
        skippedNames.push(bot.name);
      };

      for (const bot of d.bots) {
        if (bot.archived) continue;
        if (bot.status !== "running" && bot.status !== "paused" && bot.status !== "error") continue;
        const account = findAccount(bot.accountId);
        const tradable = isAccountTradable(account);
        if (closePositions && tradable) {
          beginStop(bot, "kill_switch", true);
          result.stopped++;
          continue;
        }
        // Selling needs a working account. Halting the strategy and trying to cancel its orders does not.
        const orders = openOrdersOf(bot.id).length;
        if (bot.status === "running") {
          pauseBot(bot, "kill_switch");
          result.paused++;
        } else if (tradable && orders > 0) {
          cancelAllOrders(bot, "kill switch");
        }
        if (closePositions) {
          skip(bot, `Kill switch: cannot close positions — account ${accountStatusText(account)}`);
        } else if (!tradable && orders > 0) {
          skip(
            bot,
            `Kill switch: could not cancel ${plural(orders, "open order")} — account ${accountStatusText(account)}`,
          );
        }
      }

      const parts: string[] = [];
      if (result.paused) parts.push(`${plural(result.paused, "bot")} paused, positions kept`);
      if (result.stopped) parts.push(`${plural(result.stopped, "bot")} stopping, positions being closed`);
      notify(
        "warning",
        "Kill switch activated",
        parts.length ? `${parts.join("; ")}.` : "No active bots to stop. New starts need an extra confirmation.",
        "/bots",
      );
      if (result.skipped) {
        notify(
          "error",
          `Kill switch: ${plural(result.skipped, "bot")} could not finish`,
          `${skippedNames.join(", ")}: trading is halted, but the account is not tradable. Orders or positions may still be open. Fix the account connection, then stop ${
            result.skipped === 1 ? "the bot" : "the bots"
          }.`,
          "/bots",
        );
      }
      return result;
    }),

  dismissKillSwitch: () =>
    mutate(() => {
      db().system.killSwitch = null;
      publishSystem();
    }),

  updateSettings: (input) =>
    mutate(() => {
      const d = db();
      // Default limits never carry a schedule — it's stripped like any unknown key.
      const parsed = input.defaultRisk ? DefaultRiskSchema.safeParse(input.defaultRisk) : undefined;
      if (parsed && !parsed.success) throw invalid(firstIssue(parsed.error));
      const risk = parsed?.data;
      if (input.timezone !== undefined && !isTimezone(input.timezone)) throw invalid("Unknown timezone");
      if (risk) d.system.defaultRisk = risk;
      if (input.timezone !== undefined) d.system.timezone = input.timezone;
      publishSystem();
      return d.system;
    }),
};

/* ================================================================ export */

export const mockApi: AstraApi = {
  auth,
  accounts,
  paperAccounts,
  strategies,
  markets,
  bots,
  overview,
  leaderboard,
  groups,
  notifications,
  system,
};
