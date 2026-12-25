/**
 * `bot.*` command handlers: checks against the engine's live state, then one of three write classes:
 *
 * - risk-reducing (pause, stop, cancel order): applied in memory first, then the reply waits ≤ 2 s for the commit;
 * - risk-increasing (start, resume, rename, settings, unarchive): the write commits (≤ 5 s) before it applies;
 *   a dead letter applies nothing (`INTERNAL`), a timeout applies and answers `persisted: false`;
 * - money (create, top up, withdraw, archive): check and apply in the same tick, then wait ≤ 5 s; a dead letter
 *   reverts (`INTERNAL`), a timeout answers `persisted: false` and settles in the background.
 *
 * Commands of one bot run one at a time; create and rename also hold the bot-name lock.
 */
import {
  ACCOUNT_STATUS_LABELS,
  ApiError,
  BotRiskSchema,
  buildParamsSchema,
  fromDec,
  max,
  normalizeSchedule,
  type BotRisk,
  type StrategyManifest,
  plural,
} from "@astra/shared";
import type { CommandType } from "../../bus/commands.js";
import type { EngineCommand } from "../../bus/envelope.js";
import { STRATEGY_VERSION_MISSING } from "../../strategies/registry.js";
import type { Handlers } from "../handlers.js";
import { emptyAccounting, type BotState } from "../model.js";
import { SHARE_STEP } from "../risk/normalize.js";
import { freeCash, isFinalStatus } from "../risk/reserves.js";
import { botSet } from "./dto.js";
import { fmtUsd, paramChanges, riskChanges } from "./format.js";
import {
  MONEY_WAIT_MS,
  RISK_INCREASING_WAIT_MS,
  RISK_REDUCING_WAIT_MS,
  invalid,
  notAllowed,
  notFound,
  type TradingCore,
} from "./core.js";
import type { BotRuntime } from "./runtime.js";

/** A manual close gives up after this long (the command's reply must beat its 15 s deadline). */
export const CLOSE_POSITION_DEADLINE_MS = 12_000;
/** A money write that outlived its reply keeps waiting for the commit this long per round. */
const BACKGROUND_WAIT_MS = 60_000;
const NAME_MAX = 48;

export interface CommandResult {
  ok: true;
  /** `false` = applied in memory, the write did not commit in time. */
  persisted: boolean;
}

type Issue = { message: string; path: PropertyKey[] };

function firstIssue(error: { issues: Issue[] }, labels?: Record<string, string>): string {
  const issue = error.issues[0];
  if (!issue) return "Invalid input";
  const key = issue.path[0];
  const label = typeof key === "string" && labels ? labels[key] : undefined;
  return label ? `${label}: ${issue.message}` : issue.message;
}

const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();
const marketTitle = (s: StrategyManifest, id: string): string => s.markets.find((m) => m.id === id)?.title ?? id;

function validateMarkets(s: StrategyManifest, marketIds: readonly string[]): void {
  const { min, max: most } = s.marketSelection;
  if (new Set(marketIds).size !== marketIds.length) throw invalid("Each market can be selected only once");
  if (marketIds.length < min) throw invalid(min === 1 ? "Select a market" : `Select at least ${min} markets`);
  if (marketIds.length > most) throw invalid(`Select at most ${plural(most, "market")}`);
  for (const id of marketIds) {
    if (!s.markets.some((m) => m.id === id)) throw invalid(`Market ${id} is not supported by ${s.name}`);
  }
}

function validateParams(s: StrategyManifest, params: Record<string, unknown>): Record<string, unknown> {
  const r = buildParamsSchema(s.params).safeParse(params);
  if (!r.success) throw invalid(firstIssue(r.error, Object.fromEntries(s.params.map((p) => [p.key, p.label]))));
  return r.data as Record<string, unknown>;
}

function validateRisk(risk: BotRisk, prev: BotRisk): BotRisk {
  const r = BotRiskSchema.safeParse(risk);
  if (!r.success) throw invalid(firstIssue(r.error));
  return withSchedule(r.data, prev);
}

/**
 * The stored form of `risk.schedule` — `null` turns it off (the key is dropped), absent keeps `prev`'s (a
 * client that doesn't know the field can't wipe it; kept as stored, even if it no longer parses), a value is stored
 * normalised.
 */
function withSchedule(risk: BotRisk, prev: BotRisk | null): BotRisk {
  const { schedule, ...rest } = risk;
  if (schedule === undefined) return prev?.schedule ? { ...rest, schedule: prev.schedule } : rest;
  return schedule === null ? rest : { ...rest, schedule: normalizeSchedule(schedule) };
}

function checkBotName(name: string): string {
  const n = name.trim();
  if (!n) throw invalid("Name is required");
  if (n.length > NAME_MAX) throw invalid(`Name must be at most ${NAME_MAX} characters`);
  return n;
}

const internal = (what: string): ApiError => new ApiError("INTERNAL", `Could not save ${what} — try again`);

export class BotCommands {
  constructor(private readonly core: TradingCore) {}

  handlers(): Handlers {
    const on =
      <T extends CommandType>(fn: (cmd: EngineCommand<T>) => Promise<unknown>) =>
      async (cmd: EngineCommand<T>) => {
        try {
          return await fn(cmd);
        } finally {
          await this.core.publishNow();
        }
      };
    return {
      "bot.create": on((c) => this.create(c)),
      "bot.start": on((c) => this.startOrResume(c.payload.botId, "start", c.payload.confirmKillSwitch, c.id)),
      "bot.resume": on((c) => this.startOrResume(c.payload.botId, "resume", c.payload.confirmKillSwitch, c.id)),
      "bot.pause": on((c) => this.pause(c.payload.botId, c.id)),
      "bot.stop": on((c) => this.stop(c.payload.botId, c.payload.mode, c.id)),
      "bot.rename": on((c) => this.rename(c.payload.botId, c.payload.name, c.id)),
      "bot.updateSettings": on((c) => this.updateSettings(c)),
      "bot.topUp": on((c) => this.topUp(c.payload.botId, c.payload.amount, c.id)),
      "bot.withdraw": on((c) => this.withdraw(c.payload.botId, c.payload.amount, c.id)),
      "bot.archive": on((c) => this.archive(c.payload.botId, c.payload.withdrawRemaining, c.id)),
      "bot.unarchive": on((c) => this.unarchive(c.payload.botId, c.id)),
      "bot.closePosition": on((c) => this.closePosition(c.payload.botId, c.payload.positionId)),
      "bot.cancelOrder": on((c) => this.cancelOrder(c.payload.botId, c.payload.orderId, c.id)),
    };
  }

  /* ================================================================ create */

  async create(cmd: EngineCommand<"bot.create">): Promise<{ botId: string; persisted: boolean }> {
    const core = this.core;
    const { input, start, confirmKillSwitch } = cmd.payload;
    return core.exclusive("names", async () => {
      const acc = core.accounts.get(input.accountId);
      if (!acc) throw notFound("Account");
      if (!core.isTradable(acc.id)) {
        throw new ApiError("ACCOUNT_NOT_TRADABLE", `Account is in ${ACCOUNT_STATUS_LABELS[acc.status]} state`);
      }
      const s = core.offered(input.strategyId) ? core.manifest(input.strategyId) : undefined;
      if (!s) throw notFound("Strategy");
      validateMarkets(s, input.marketIds);
      const params = validateParams(s, input.params);
      const name = input.name.trim();
      this.ensureNameFree(name);
      // A bot trades where its account does, for good; a promotion clones a paper bot onto a live account.
      const mode = acc.kind;
      let promotedFrom: { id: string; name: string } | null = null;
      if (input.promotedFrom !== undefined) {
        if (mode !== "live") throw invalid("Only a live bot can be promoted from a paper bot");
        const from = core.bots.get(input.promotedFrom)?.state;
        if (!from || (from.mode ?? "live") !== "paper") throw invalid("The bot to promote must be a paper bot");
        promotedFrom = { id: from.id, name: from.name };
      }
      const budget = fromDec(input.initialBudget);
      const free = max(0n, core.unallocated(acc.id));
      if (budget > free) {
        throw new ApiError("INSUFFICIENT_UNALLOCATED", `Budget exceeds unallocated balance (${fmtUsd(free)})`);
      }
      // "Create & start" under the kill switch needs the confirmation before anything is created.
      if (start && core.killSwitchActive && confirmKillSwitch !== true) {
        throw new ApiError("KILL_SWITCH_CONFIRM_REQUIRED", "Kill switch is active — confirm to start the bot anyway");
      }

      const group = cmd.id;
      const now = this.now();
      const state: BotState = {
        id: this.newId(),
        name,
        accountId: acc.id,
        strategyId: s.id,
        strategyVersion: s.version,
        status: "idle",
        statusReason: null,
        errorMessage: null,
        archived: false,
        params,
        risk: withSchedule(input.risk, null),
        marketSelection: [...input.marketIds],
        halted: true,
        acct: emptyAccounting(),
        positions: new Map(),
        orders: new Map(),
        reservedCash: 0n,
        reservedShares: new Map(),
        pendingCommand: 0n,
        nextClientSeq: 1,
        createdAt: now,
        startedAt: null,
        lastActiveAt: now,
        runtimeMs: 0,
        runningSince: null,
        mode,
        promotedFrom,
      };
      const rt = core.addBot(state);
      core.setDayBase(state.id, null);
      const ledger = core.inGroup(group, () => {
        core.enqueue({
          kind: "bot.insert",
          row: {
            id: state.id,
            accountId: state.accountId,
            strategyId: state.strategyId,
            strategyVersion: state.strategyVersion,
            mode,
            ...(promotedFrom ? { promotedFrom: promotedFrom.id } : {}),
            createdAt: now,
            ...botSet(state, now),
          },
        });
        core.enqueue({
          kind: "configVersion",
          row: {
            id: this.newId(),
            botId: state.id,
            ts: now,
            params: state.params,
            marketSelection: state.marketSelection,
            risk: state.risk,
            changedBy: "create",
          },
        });
        core.log(state.id, "INFO", "SYSTEM", "Bot created", { strategyId: s.id, version: s.version });
        return core.ledger(rt, "initial", budget, cmd.id);
      });
      core.ui.bot(state.id);

      const outcome = await core.wait(group, MONEY_WAIT_MS);
      if (outcome === "deadletter") {
        ledger.undo();
        core.dropBot(rt);
        throw internal("the bot");
      }
      if (outcome === "committed") ledger.settle();
      else this.settleLater(group, ledger);

      let persisted = outcome === "committed";
      if (start) {
        // The bot exists now: a failed start is logged and the create still answers its id, so a retry of the
        // same Idempotency-Key cannot create a second bot (DEC-028).
        try {
          persisted = (await core.startBot(rt, "start", `${group}:start`, confirmKillSwitch === true)) && persisted;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          core.log(state.id, "ERROR", "SYSTEM", `Could not start: ${message}`, { reason: message });
        }
      }
      return { botId: state.id, persisted };
    });
  }

  /* ================================================================ status */

  async startOrResume(
    botId: string,
    kind: "start" | "resume",
    confirmKillSwitch: boolean | undefined,
    group: string,
  ): Promise<CommandResult> {
    const core = this.core;
    const rt = core.runtime(botId);
    return core.exclusive(botId, async () => {
      core.ensureAllowed(kind, rt, { confirmKillSwitch: confirmKillSwitch === true });
      const persisted = await core.startBot(rt, kind, group, confirmKillSwitch === true);
      return { ok: true, persisted };
    });
  }

  async pause(botId: string, group: string): Promise<CommandResult> {
    const core = this.core;
    const rt = core.runtime(botId);
    await this.halting(rt, () => {
      core.ensureAllowed("pause", rt);
      core.inGroup(group, () => core.pauseBot(rt, "manual"));
    });
    return this.reduced(rt, group);
  }

  async stop(botId: string, mode: "pause" | "close", group: string): Promise<CommandResult> {
    const core = this.core;
    const rt = core.runtime(botId);
    await this.halting(rt, () => {
      core.ensureAllowed("stop", rt);
      core.inGroup(group, () => {
        if (mode === "close") core.beginStop(rt, "manual");
        else if (rt.state.status !== "paused") core.pauseBot(rt, "manual");
      });
    });
    return this.reduced(rt, group);
  }

  /**
   * Applies a pause or stop. A running bot is halted at once: the bot's lock may be held by a command that waits for
   * the database (like the kill switch, a pause does not wait for it). Any other bot places no orders, and its lock
   * may belong to a start that has to finish first.
   */
  private halting(rt: BotRuntime, apply: () => void): Promise<void> {
    if (rt.state.status !== "running") return this.core.exclusive(rt.id, async () => apply());
    return Promise.resolve(apply());
  }

  /* ================================================================ config */

  async rename(botId: string, name: string, group: string): Promise<CommandResult> {
    const core = this.core;
    const rt = core.runtime(botId);
    return core.exclusive("names", () =>
      core.exclusive(botId, async () => {
        core.ensureAllowed("rename", rt);
        const next = checkBotName(name);
        const s = rt.state;
        if (next === s.name) return { ok: true, persisted: true };
        this.ensureNameFree(next, s.id);
        core.enqueue({ kind: "bot.update", id: s.id, set: { name: next, updatedAt: this.now() } }, group);
        const persisted = await this.increasing(group, "the name");
        const prev = s.name;
        s.name = next;
        // Re-written after the apply: a bot write queued meanwhile carried the old name.
        core.persistBot(s);
        core.log(s.id, "INFO", "CONFIG", `Bot renamed: “${prev}” → “${next}”`, { from: prev, to: next }, "config");
        core.ui.bot(s.id);
        return { ok: true, persisted };
      }),
    );
  }

  async updateSettings(cmd: EngineCommand<"bot.updateSettings">): Promise<CommandResult> {
    const core = this.core;
    const { botId, input } = cmd.payload;
    const rt = core.runtime(botId);
    return core.exclusive(botId, async () => {
      core.ensureAllowed("edit", rt);
      const s = rt.state;
      const def = core.strategyDef(s.strategyId, s.strategyVersion);
      if (!def) throw notAllowed(STRATEGY_VERSION_MISSING(s.strategyVersion));
      const manifest = def.manifest;
      validateMarkets(manifest, input.marketIds);
      const params = validateParams(manifest, input.params);
      const risk = validateRisk(input.risk, s.risk);

      const paramDiffs = paramChanges(s.params, params);
      const added = input.marketIds.filter((m) => !s.marketSelection.includes(m));
      const removed = s.marketSelection.filter((m) => !input.marketIds.includes(m));
      const riskDiffs = riskChanges(s.risk, risk);
      if (paramDiffs.length === 0 && added.length === 0 && removed.length === 0 && riskDiffs.length === 0) {
        return { ok: true, persisted: true };
      }

      const now = this.now();
      const marketSelection = [...input.marketIds];
      core.enqueue({ kind: "bot.update", id: s.id, set: { params, risk, marketSelection, updatedAt: now } }, cmd.id);
      core.enqueue(
        {
          kind: "configVersion",
          row: { id: this.newId(), botId: s.id, ts: now, params, marketSelection, risk, changedBy: "user" },
        },
        cmd.id,
      );
      const persisted = await this.increasing(cmd.id, "the settings");

      if (paramDiffs.length > 0) {
        core.log(
          s.id,
          "INFO",
          "CONFIG",
          `Params changed: ${paramDiffs.join(", ")}`,
          { before: s.params, after: params },
          "config",
        );
      }
      if (added.length > 0 || removed.length > 0) {
        const parts: string[] = [];
        if (added.length > 0) parts.push(`added ${added.map((m) => marketTitle(manifest, m)).join(", ")}`);
        if (removed.length > 0) parts.push(`removed ${removed.map((m) => marketTitle(manifest, m)).join(", ")}`);
        core.log(s.id, "INFO", "CONFIG", `Markets changed: ${parts.join("; ")}`, { added, removed }, "config");
      }
      if (riskDiffs.length > 0) {
        core.log(
          s.id,
          "INFO",
          "CONFIG",
          `Risk limits changed: ${riskDiffs.join(", ")}`,
          { before: s.risk, after: risk },
          "config",
        );
      }
      s.params = params;
      s.marketSelection = marketSelection;
      s.risk = risk;
      core.persistBot(s);
      rt.refreshRisk();
      core.ui.bot(s.id);
      core.ui.metrics(s.id);
      return { ok: true, persisted };
    });
  }

  /* ================================================================ money */

  async topUp(botId: string, amount: string, commandId: string): Promise<CommandResult> {
    const core = this.core;
    const rt = core.runtime(botId);
    return core.exclusive(botId, async () => {
      core.ensureAllowed("budget", rt);
      const value = fromDec(amount);
      const free = max(0n, core.unallocated(rt.state.accountId));
      if (value > free) {
        throw new ApiError("INSUFFICIENT_UNALLOCATED", `Amount exceeds unallocated balance (${fmtUsd(free)})`);
      }
      const op = core.inGroup(commandId, () => core.ledger(rt, "top_up", value, commandId));
      return this.money(commandId, op, "the top up");
    });
  }

  async withdraw(botId: string, amount: string, commandId: string): Promise<CommandResult> {
    const core = this.core;
    const rt = core.runtime(botId);
    return core.exclusive(botId, async () => {
      core.ensureAllowed("budget", rt);
      const value = fromDec(amount);
      // Net of a top up still being saved (`pending_command`): a dead letter would take that cash back.
      const free = max(0n, freeCash(rt.state));
      if (value > free) throw new ApiError("INSUFFICIENT_FREE_CASH", `Amount exceeds free cash (${fmtUsd(free)})`);
      const op = core.inGroup(commandId, () => core.ledger(rt, "withdraw", value, commandId));
      return this.money(commandId, op, "the withdrawal");
    });
  }

  async archive(botId: string, withdrawRemaining: boolean, commandId: string): Promise<CommandResult> {
    const core = this.core;
    const rt = core.runtime(botId);
    return core.exclusive(botId, async () => {
      core.ensureAllowed("archive", rt);
      const s = rt.state;
      if (s.reservedCash > 0n) throw notAllowed("Cancel open orders before archiving");
      if (s.pendingCommand > 0n) throw notAllowed("A budget change is still being saved — try again in a moment");
      const cash = s.acct.cash;
      // An archived bot always has $0 cash.
      if (cash > 0n && !withdrawRemaining) throw notAllowed("Withdraw the remaining cash before archiving");
      const op = core.inGroup(commandId, () => {
        const ledger = cash > 0n ? core.ledger(rt, "withdraw", cash, commandId) : null;
        s.archived = true;
        core.log(s.id, "INFO", "SYSTEM", "Bot archived", {});
        core.persistBot(s);
        core.syncTokens(rt);
        core.ui.bot(s.id);
        core.ui.account(s.accountId);
        return {
          settle: () => ledger?.settle(),
          undo: () => {
            s.archived = false;
            ledger?.undo();
            core.persistBot(s);
            core.ui.bot(s.id);
            core.ui.account(s.accountId);
          },
        };
      });
      return this.money(commandId, op, "the archive");
    });
  }

  async unarchive(botId: string, group: string): Promise<CommandResult> {
    const core = this.core;
    const rt = core.runtime(botId);
    return core.exclusive(botId, async () => {
      core.ensureAllowed("unarchive", rt);
      const s = rt.state;
      const now = this.now();
      const next: BotState = {
        ...s,
        archived: false,
        status: "stopped",
        statusReason: "manual",
        errorMessage: null,
        lastActiveAt: now,
      };
      core.enqueue({ kind: "bot.update", id: s.id, set: botSet(next, now) }, group);
      const persisted = await this.increasing(group, "the bot");
      s.archived = false;
      core.log(s.id, "INFO", "SYSTEM", "Bot unarchived — stopped with $0 budget, top up to start it", {});
      core.setStatus(s, "stopped", "manual", null, now);
      core.persistBot(s);
      core.ui.account(s.accountId);
      return { ok: true, persisted };
    });
  }

  /* ================================================================ positions & orders */

  async closePosition(botId: string, positionId: string): Promise<CommandResult> {
    const core = this.core;
    const rt = core.runtime(botId);
    const p = await core.exclusive(botId, async () => {
      const open = core.openPosition(botId, positionId);
      if (!open || open.shares <= 0n) {
        if (open || core.router.trades.position(botId, positionId)) throw notAllowed("Position is already closed");
        throw notFound("Position");
      }
      if (open.shares < SHARE_STEP)
        throw notAllowed("The position is under 0.01 share — it cannot be sold and will be redeemed at resolution");
      const market = core.catalogMarket(open.marketId);
      core.ensureAllowed("closePosition", rt, market ? { market } : {});
      core.log(
        rt.id,
        "INFO",
        "STRATEGY",
        `Closing position manually: ${market?.title ?? open.marketId} — ${open.outcome}`,
        {
          positionId: open.id,
          marketId: open.marketId,
          tokenId: open.tokenId,
        },
      );
      return open;
    });
    // The closing loop runs outside the bot lock: a pause / stop must not wait up to 12 s behind it.
    const matched = await core.closeLoop(rt, p.tokenId, "close_position", this.now() + CLOSE_POSITION_DEADLINE_MS);
    if (matched <= 0n) {
      const unanswered = [...rt.state.orders.values()].some(
        (o) => o.tokenId === p.tokenId && o.closing && !isFinalStatus(o.status),
      );
      throw new ApiError(
        "EXCHANGE_ERROR",
        unanswered
          ? "The exchange has not confirmed the closing order yet — check the position before trying again"
          : "Could not close the position — no liquidity",
      );
    }
    return { ok: true, persisted: true };
  }

  async cancelOrder(botId: string, orderId: string, group: string): Promise<CommandResult> {
    const core = this.core;
    const rt = core.runtime(botId);
    // Without the bot's lock: it may be held by a command that waits for the database.
    const o = rt.state.orders.get(orderId);
    if (!o || isFinalStatus(o.status)) {
      const known = o ?? core.router.order(orderId);
      if (known && known.botId === botId) throw notAllowed("Order is no longer open");
      throw notFound("Order");
    }
    core.ensureAllowed("cancelOrder", rt);
    if (o.delayed) throw notAllowed("Order is in matching delay, try again in a moment");
    core.inGroup(group, () => core.router.cancel(rt, orderId, "cancelled by user"));
    return this.reduced(rt, group);
  }

  /* ================================================================ helpers */

  private now(): number {
    return this.core.clock();
  }

  private newId(): string {
    return this.core.id();
  }

  private ensureNameFree(name: string, excludeId?: string): void {
    for (const rt of this.core.bots.values()) {
      if (rt.id !== excludeId && sameName(rt.state.name, name)) {
        throw new ApiError("NAME_TAKEN", `A bot named “${rt.state.name}” already exists`);
      }
    }
  }

  /** Risk-reducing reply: after the commit, but within 2 s; a dead letter is logged and answers `persisted: false`. */
  private async reduced(rt: BotRuntime, group: string): Promise<CommandResult> {
    const outcome = await this.core.wait(group, RISK_REDUCING_WAIT_MS);
    if (outcome === "deadletter") this.core.writeFailed(rt.id, group);
    return { ok: true, persisted: outcome === "committed" };
  }

  /** Risk-increasing: the write must commit first; a dead letter applies nothing. */
  private async increasing(group: string, what: string): Promise<boolean> {
    const outcome = await this.core.wait(group, RISK_INCREASING_WAIT_MS);
    if (outcome === "deadletter") throw internal(what);
    return outcome === "committed";
  }

  /** Money: applied already; a dead letter reverts, a timeout settles in the background. */
  private async money(group: string, op: { settle(): void; undo(): void }, what: string): Promise<CommandResult> {
    const outcome = await this.core.wait(group, MONEY_WAIT_MS);
    if (outcome === "deadletter") {
      op.undo();
      throw internal(what);
    }
    if (outcome === "committed") op.settle();
    else this.settleLater(group, op);
    return { ok: true, persisted: outcome === "committed" };
  }

  private settleLater(group: string, op: { settle(): void; undo(): void }): void {
    const loop = async (): Promise<void> => {
      for (;;) {
        const outcome = await this.core.wait(group, BACKGROUND_WAIT_MS);
        if (outcome === "committed") return op.settle();
        if (outcome === "deadletter") return op.undo();
      }
    };
    void loop();
  }
}
