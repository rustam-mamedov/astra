import { createHash } from "node:crypto";
import { fromDec, PAPER_ACCOUNTS_MAX, paperAmountError, toDec } from "@astra/shared";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { CommandPayload } from "../../bus/commands.js";
import { ApiError, validation } from "../../common/errors.js";
import { newId } from "../../common/ids.js";
import type { Db } from "../../db/client.js";
import * as s from "../../db/schema.js";
import { isVenueError } from "../../venues/errors.js";
import { newPaperKey, paperCreds } from "../../venues/paper/account-venue.js";
import { PaperVenueError, type PaperOp, type PaperVenue } from "../../venues/paper/types.js";
import type { AccountHandle, AccountVenue, Address } from "../../venues/types.js";
import type { AccountRow, AccountServiceOptions, AccountTradingListener, Live } from "./account-types.js";
import { ensureNameFree, notAllowed, paperRow, requireBox, uniqueViolation } from "./checks.js";
import { ACCOUNT_MESSAGES, errText } from "./messages.js";

/** The virtual cash of one paper account never exceeds this. */
const PAPER_CASH_CAP = 100_000_000_000_000n;

/** What the paper commands use of the account service: its locks, open accounts and status. */
export interface PaperHost {
  withLock<T>(accountId: string, fn: () => Promise<T>): Promise<T>;
  /** Opens a paper account whose row was just created; a failure leaves it in `error`. */
  open(row: AccountRow): Promise<Live>;
  /** The tracked account, inside `withLock`; throws `NOT_FOUND` once it is deleted. */
  liveOf(row: AccountRow): Live;
  /** Recomputes the status and publishes the account. */
  refresh(l: Live, force: boolean): Promise<unknown>;
  trading(): AccountTradingListener | null;
  stopped(): boolean;
}

/**
 * Commands of paper accounts: create, deposit, withdraw, and the closing of their wallets. The paper venue's ledger
 * is the source of truth: every command carries its id as the ledger's `op_id`, so a repeat finds what was done even
 * after the reply cache and the command journal have forgotten it.
 */
export class PaperAccountCommands {
  private sweeping: Promise<void> | null = null;

  constructor(
    private readonly o: AccountServiceOptions,
    private readonly host: PaperHost,
  ) {}

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private get db(): Db {
    return this.o.db;
  }

  private requirePaper(): { venue: PaperVenue; accounts: AccountVenue } {
    if (!this.o.paper) throw new ApiError("ACCOUNT_NOT_TRADABLE", ACCOUNT_MESSAGES.paperUnavailable);
    return this.o.paper;
  }

  /**
   * A paper account: a random signing key (the wallet is its own address, EOA), CLOB credentials derived locally,
   * the secrets sealed like a live account's; the venue creates the wallet with the starting balance (ledger
   * `init`, `opId` = the command id). The account row goes first (`paper_wallets.account_id` refers to it) and is
   * soft-deleted again if the venue refuses.
   */
  async create(p: CommandPayload<"account.createPaper">, opId: string): Promise<{ accountId: string }> {
    const name = p.input.name.trim();
    const amountError = paperAmountError(p.input.initialBalance, "initial");
    if (amountError) throw validation(amountError);
    const initial = fromDec(p.input.initialBalance);
    const op: PaperOp = {
      opId,
      requestHash: requestHash("account.createPaper", { name, initialBalance: toDec(initial) }),
    };
    const replayed = await this.replayedCreate(op);
    if (replayed) return { accountId: replayed };
    const paper = this.requirePaper();
    const box = requireBox(this.o.box);
    const [count] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(s.accounts)
      .where(and(eq(s.accounts.kind, "paper"), isNull(s.accounts.deletedAt)));
    if ((count?.n ?? 0) >= PAPER_ACCOUNTS_MAX) throw notAllowed(ACCOUNT_MESSAGES.paperLimit);
    await ensureNameFree(this.db, name);
    const key = newPaperKey();
    const id = newId();
    const now = new Date(this.now());
    let row: AccountRow | undefined;
    try {
      [row] = await this.db
        .insert(s.accounts)
        .values({
          id,
          name,
          kind: "paper",
          platform: "polymarket",
          walletAddress: key.address,
          walletType: "EOA",
          signerAddress: key.address,
          secrets: box.seal(id, {
            privateKey: key.privateKey,
            relayerApiKey: "paper",
            clobCreds: JSON.stringify(paperCreds(key.privateKey)),
          }),
          secretsMask: { privateKey: "paper", relayerApiKey: "paper" },
          approvalsOk: true,
          status: "connected",
          statusMessage: null,
          realCashMicros: initial,
          positionsValueMicros: 0n,
          lastSyncedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
    } catch (err) {
      throw uniqueViolation(err, name) ?? err;
    }
    if (!row) throw new Error("account insert returned no row");
    try {
      await paper.venue.createWallet(op, { accountId: id, wallet: key.address, initialCash: initial });
    } catch (err) {
      // The answer was lost but the venue committed the wallet (its `init` ledger row): the account is good.
      if ((await this.replayedCreate(op).catch(() => null)) !== id) {
        await this.db
          .update(s.accounts)
          .set({ secrets: null, deletedAt: new Date(this.now()), updatedAt: new Date(this.now()) })
          .where(eq(s.accounts.id, id));
        throw paperError(err);
      }
    }
    const created = row;
    await this.host.withLock(id, async () => {
      const l = await this.host.open(created);
      await this.host.refresh(l, true);
    });
    this.o.log.info({ accountId: id, wallet: key.address, initial: toDec(initial) }, "paper account created");
    return { accountId: id };
  }

  /** A `createPaper` already done under this `opId` (the venue's ledger outlives the command journal). */
  private async replayedCreate(op: PaperOp): Promise<string | null> {
    const [r] = await this.db
      .select({ accountId: s.paperWallets.accountId, requestHash: s.paperLedger.requestHash })
      .from(s.paperLedger)
      .innerJoin(s.paperWallets, eq(s.paperWallets.address, s.paperLedger.address))
      .where(and(eq(s.paperLedger.opId, op.opId), eq(s.paperLedger.kind, "init")));
    if (!r?.accountId) return null;
    if (r.requestHash !== op.requestHash) throw idempotencyConflict();
    // A failed create soft-deleted its account (the venue closes the orphan wallet): that is not a result to return.
    const [acc] = await this.db
      .select({ deletedAt: s.accounts.deletedAt })
      .from(s.accounts)
      .where(eq(s.accounts.id, r.accountId));
    if (acc?.deletedAt)
      throw paperError(
        new PaperVenueError("unavailable", "An earlier attempt failed. Close this dialog and try again"),
      );
    return r.accountId;
  }

  /**
   * A deposit / withdraw already done under this `opId` (its ledger row; the reply cache and the command journal
   * may have expired): answered again without re-running the checks of a new one (the cash cap, `unallocated`,
   * which the first run already moved). Another payload under the key → 409.
   */
  private async replayedTransfer(op: PaperOp): Promise<boolean> {
    const [r] = await this.db
      .select({ requestHash: s.paperLedger.requestHash })
      .from(s.paperLedger)
      .where(eq(s.paperLedger.opId, op.opId));
    if (!r) return false;
    if (r.requestHash !== op.requestHash) throw idempotencyConflict();
    return true;
  }

  /** Adds virtual cash (ledger `deposit`); the account's cash never exceeds $100M. */
  async deposit(p: CommandPayload<"account.paperDeposit">, opId: string): Promise<{ accountId: string }> {
    const { row, amount, op } = await this.transfer("account.paperDeposit", p, opId);
    return this.host.withLock(row.id, async () => {
      if (await this.replayedTransfer(op)) return { accountId: row.id };
      const { l, h, paper } = this.openOf(row);
      const cash = await paperCall(() => paper.accounts.balances(h));
      if (cash.cash + amount > PAPER_CASH_CAP) throw validation(ACCOUNT_MESSAGES.paperCashCap);
      await paperCall(() => paper.venue.deposit(op, l.wallet, amount));
      await this.afterTransfer(l, h, paper);
      this.o.log.info({ accountId: row.id, amount: toDec(amount) }, "paper deposit");
      return { accountId: row.id };
    });
  }

  /**
   * Takes virtual cash out (ledger `withdraw`): at most the account's `unallocated`. The amount is held out of
   * `unallocated` in the core while the venue works, so a bot top up can't take the same money meanwhile.
   */
  async withdraw(p: CommandPayload<"account.paperWithdraw">, opId: string): Promise<{ accountId: string }> {
    const { row, amount, op } = await this.transfer("account.paperWithdraw", p, opId);
    return this.host.withLock(row.id, async () => {
      if (await this.replayedTransfer(op)) return { accountId: row.id };
      const { l, h, paper } = this.openOf(row);
      const trading = this.host.trading();
      const release = trading?.withhold ? trading.withhold(row.id, amount) : () => {};
      if (!release) throw new ApiError("INSUFFICIENT_UNALLOCATED", ACCOUNT_MESSAGES.paperWithdrawTooMuch);
      try {
        await paperCall(() => paper.venue.withdraw(op, l.wallet, amount));
      } catch (err) {
        release();
        throw err;
      }
      // The core still counts the withdrawn cash until it is read again: a bot top up must not take it meanwhile.
      if (await this.afterTransfer(l, h, paper)) release();
      else setTimeout(release, 2 * this.o.syncIntervalMs).unref?.();
      this.o.log.info({ accountId: row.id, amount: toDec(amount) }, "paper withdraw");
      return { accountId: row.id };
    });
  }

  private async transfer(
    type: "account.paperDeposit" | "account.paperWithdraw",
    p: CommandPayload<"account.paperDeposit">,
    opId: string,
  ): Promise<{ row: AccountRow; amount: bigint; op: PaperOp }> {
    const row = await paperRow(this.db, p.accountId);
    const amountError = paperAmountError(p.input.amount, "transfer");
    if (amountError) throw validation(amountError);
    const amount = fromDec(p.input.amount);
    return { row, amount, op: { opId, requestHash: requestHash(type, { accountId: row.id, amount: toDec(amount) }) } };
  }

  /** The open paper account under the lock; not open (venue down) → `ACCOUNT_NOT_TRADABLE`. */
  private openOf(row: AccountRow): {
    l: Live;
    h: AccountHandle;
    paper: { venue: PaperVenue; accounts: AccountVenue };
  } {
    const paper = this.requirePaper();
    const l = this.host.liveOf(row);
    if (!l.handle) throw new ApiError("ACCOUNT_NOT_TRADABLE", l.hardError ?? ACCOUNT_MESSAGES.paperUnavailable);
    return { l, h: l.handle, paper };
  }

  /**
   * After a deposit / withdraw: the new cash in the core and in `accounts.real_cash_micros`, then the event. The venue
   * has moved the money by now, so a failure here is not the command's: answered as failed, it would be sent again under
   * a new key and move the money twice. `false`: the next sync reads the cash.
   */
  private async afterTransfer(l: Live, h: AccountHandle, paper: { accounts: AccountVenue }): Promise<boolean> {
    try {
      const readAt = this.now();
      const { cash } = await paper.accounts.balances(h);
      this.host.trading()?.setRealCash(l.id, cash, readAt);
      await this.db
        .update(s.accounts)
        .set({ realCashMicros: cash, lastSyncedAt: new Date(readAt), updatedAt: new Date(this.now()) })
        .where(eq(s.accounts.id, l.id));
      await this.host.refresh(l, true);
      return true;
    } catch (err) {
      this.o.log.warn({ accountId: l.id, err: errText(err) }, "paper transfer done, but the new cash was not read");
      return false;
    }
  }

  /**
   * Wallets of deleted paper accounts the venue has not closed (`paper_wallets.closed_at` null): the deletion ran
   * while paper trading was off or the venue was down. Each is closed now; a failure waits for the next `up`.
   */
  closeDeletedWallets(): Promise<void> {
    this.sweeping ??= this.sweepDeletedWallets().finally(() => (this.sweeping = null));
    return this.sweeping;
  }

  private async sweepDeletedWallets(): Promise<void> {
    const paper = this.o.paper;
    if (!paper || this.host.stopped()) return;
    let rows: { wallet: string; accountId: string | null }[];
    try {
      rows = await this.db
        .select({ wallet: s.paperWallets.address, accountId: s.paperWallets.accountId })
        .from(s.paperWallets)
        .innerJoin(s.accounts, eq(s.accounts.id, s.paperWallets.accountId))
        .where(and(isNotNull(s.accounts.deletedAt), isNull(s.paperWallets.closedAt)));
    } catch (err) {
      this.o.log.warn({ err: String(err) }, "deleted paper wallets not read");
      return;
    }
    for (const r of rows) {
      if (this.host.stopped()) return;
      try {
        await paper.venue.closeWallet(r.wallet as Address);
        this.o.log.info({ accountId: r.accountId, wallet: r.wallet }, "wallet of a deleted paper account closed");
      } catch (err) {
        if (err instanceof PaperVenueError && err.code === "unknown_wallet") continue;
        this.o.log.warn(
          { accountId: r.accountId, wallet: r.wallet, err: String(err) },
          "wallet of a deleted paper account not closed",
        );
      }
    }
  }

  /**
   * Account deleted: the venue cancels the wallet's orders and closes it (already closed / unknown is fine). With
   * paper trading disabled nothing trades on the wallet: the row is deleted without it.
   */
  async closeWallet(row: AccountRow): Promise<void> {
    const paper = this.o.paper;
    if (!paper) return;
    try {
      await paper.venue.closeWallet(row.walletAddress as Address);
    } catch (err) {
      if (err instanceof PaperVenueError && err.code === "unknown_wallet") return;
      throw paperError(err);
    }
  }
}

const idempotencyConflict = (): ApiError =>
  new ApiError("IDEMPOTENCY_CONFLICT", "This request key was already used for a different action");

/** `paper_ledger.request_hash` — sha256 of the command type and its canonical payload. */
function requestHash(type: string, payload: Record<string, string>): string {
  const canonical = JSON.stringify([
    type,
    Object.keys(payload)
      .sort()
      .map((k) => [k, payload[k]]),
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

/** A paper venue failure as the API answers it. */
function paperError(err: unknown): unknown {
  if (err instanceof PaperVenueError) {
    switch (err.code) {
      case "conflict":
        return idempotencyConflict();
      case "insufficient":
        return new ApiError("INSUFFICIENT_UNALLOCATED", ACCOUNT_MESSAGES.paperWithdrawTooMuch);
      case "unavailable":
        return new ApiError("ACCOUNT_NOT_TRADABLE", ACCOUNT_MESSAGES.paperUnavailable);
      default:
        return new ApiError("EXCHANGE_ERROR", `Paper venue: ${err.message}`);
    }
  }
  if (isVenueError(err) && err.kind === "network")
    return new ApiError("ACCOUNT_NOT_TRADABLE", ACCOUNT_MESSAGES.paperUnavailable);
  return err;
}

async function paperCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw paperError(err);
  }
}
