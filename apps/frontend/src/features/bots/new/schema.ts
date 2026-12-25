import {
  ACCOUNT_STATUS_LABELS,
  buildParamsSchema,
  cmpDec,
  CreateBotInputSchema,
  defaultParams,
  fromDec,
  isNegativeDec,
  max,
  roundSize,
  toDec,
  tryParseDec,
  type Account,
  type Bot,
  type BotGroup,
  type BotMode,
  type BotRisk,
  type CreateBotInput,
  type Dec,
  type Market,
  type StrategyManifest,
  type StrategyMarket,
} from "@astra/shared";
import { zodResolver } from "@hookform/resolvers/zod";
import type { Resolver } from "react-hook-form";
import { z } from "zod";
import { floorCents } from "@/features/bots/detail/lib";
import { formatMoney } from "@/lib/format";
import { currentOfSeries } from "@/lib/paper";
import { riskFormSchema } from "@/lib/risk-form";

/* ---------------------------------------------------------------- constants */

/** Polymarket CLOB order minimums: marketable orders from $1, limit orders from 5 shares. */
export const MIN_ORDER_USD: Dec = "1";
export const MIN_ORDER_SHARES = 5n;

/** Fallback risk limits, used only when `SystemState.defaultRisk` is unavailable. */
export const DEFAULT_RISK: BotRisk = {
  stopLoss: { type: "percent", value: "20", action: "stop_close" },
  maxOrderUsd: "25",
  maxOpenPositions: 5,
  maxExposurePerMarket: { type: "percent", value: "30" },
};

export const STEPS = [
  { id: "strategy", label: "Strategy" },
  { id: "markets", label: "Markets" },
  { id: "params", label: "Parameters" },
  { id: "budget", label: "Budget & risk" },
  { id: "review", label: "Review" },
] as const;
export type StepId = (typeof STEPS)[number]["id"];

/* ---------------------------------------------------------------- form values */

export interface WizardValues {
  strategyId: string;
  marketIds: string[];
  params: Record<string, unknown>;
  name: string;
  /** Live or paper: which kind of account funds the bot (the server derives the mode from the account). */
  mode: BotMode;
  accountId: string;
  /** Raw text of the amount (`Dec` once valid). */
  initialBudget: string;
  /** Amounts as raw text, like `initialBudget`. */
  risk: BotRisk;
  /** "Clone to live account": the paper bot being promoted. */
  promotedFrom?: string;
  /** The group the bot joins (absent: No group). Sent beside the input, not in it (see `toCreateInput`). */
  groupId?: string;
}

/** Fields validated when leaving each step. */
export const STEP_FIELDS: Record<StepId, (keyof WizardValues)[]> = {
  strategy: ["strategyId"],
  markets: ["marketIds"],
  params: ["params"],
  budget: ["name", "groupId", "mode", "accountId", "initialBudget", "risk"],
  review: [],
};

export interface AccountOption {
  account: Account;
  /** The account's server-computed unallocated cash, floored to cents. */
  unallocated: Dec;
  /** Set when the account can't back a new bot (only a `connected` one can). */
  disabledReason?: string;
  activeBots: number;
}

export interface WizardContext {
  strategies: Map<string, StrategyManifest>;
  accounts: Map<string, AccountOption>;
  /** Lower-cased names of existing bots (names are unique). */
  takenNames: Set<string>;
  /** Minimum order in USD per strategy-market id (from current prices). */
  minOrderByMarket: Map<string, Dec>;
  /** Taker delay in ms per strategy-market id (its current market's `takerDelayMs`; absent: none). */
  takerDelayByMarket: Map<string, number>;
  /** Paper accounts can back new bots (`SystemState.paperEnabled`). */
  paperEnabled: boolean;
  /** Promoting a paper bot: the mode is fixed to live and the risk limits are flagged for review. */
  promote?: { id: string; name: string };
  /** Groups by id; absent while they load or when they failed to (the wizard doesn't wait on them). */
  groups?: Map<string, BotGroup>;
}

/* ---------------------------------------------------------------- derived data */

export function buildAccountOptions(accounts: Account[], bots: Bot[], paperEnabled = true): AccountOption[] {
  return accounts
    .filter((a) => !a.deleted)
    .map((account) => {
      const own = bots.filter((b) => b.accountId === account.id && !b.archived);
      return {
        account,
        unallocated: isNegativeDec(account.unallocated) ? "0" : floorCents(account.unallocated),
        activeBots: own.length,
        disabledReason:
          account.kind === "paper" && !paperEnabled
            ? "Paper trading is turned off"
            : account.status === "connected"
              ? undefined
              : `Account is in ${ACCOUNT_STATUS_LABELS[account.status]} state`,
      };
    });
}

/** Accounts that can back a new bot of `mode` right now. */
export function fundingAccounts(ctx: Pick<WizardContext, "accounts">, mode: BotMode): AccountOption[] {
  return [...ctx.accounts.values()].filter((o) => o.account.kind === mode && !o.disabledReason);
}

/** The market currently backing a strategy market: itself, or the open market of a series. */
export function currentMarketFor(sm: StrategyMarket, markets: Market[]): Market | undefined {
  if (sm.kind === "market") return markets.find((m) => m.id === sm.id);
  return currentOfSeries(sm.id, markets);
}

/** Smallest order the CLOB accepts on a market: max($1, 5 shares of the priciest outcome). */
export function minOrderUsd(market: Market | undefined): Dec {
  const top = Object.values(market?.prices ?? {}).reduce((m, p) => max(m, fromDec(p)), 0n);
  return toDec(max(fromDec(MIN_ORDER_USD), roundSize(MIN_ORDER_SHARES * top, 2, "ceil")));
}

export function minOrderFor(marketIds: string[], ctx: Pick<WizardContext, "minOrderByMarket">): Dec {
  return marketIds.reduce<Dec>((m, id) => {
    const v = ctx.minOrderByMarket.get(id) ?? MIN_ORDER_USD;
    return cmpDec(v, m) > 0 ? v : m;
  }, MIN_ORDER_USD);
}

/* ---------------------------------------------------------------- schema */

const RiskSchema = riskFormSchema({
  stopLoss: "Enter a value",
  maxOrder: "Enter an amount",
  count: "Enter a number",
  exposure: "Enter a value",
  positive: "Must be greater than 0",
  positiveUsd: "Must be greater than $0",
  wholeNumber: "Must be a whole number",
});

/** CreateBotInputSchema narrowed by the chosen strategy, account balances and market minimums. */
export function buildWizardSchema(strategyId: string, ctx: WizardContext) {
  const strategy = ctx.strategies.get(strategyId);
  const sel = strategy?.marketSelection ?? { min: 1, max: 1 };
  const minMsg = sel.min <= 1 ? "Select a market" : `Select at least ${sel.min} markets`;
  const maxMsg = sel.max === 1 ? "Select only one market" : `Select up to ${sel.max} markets`;

  return CreateBotInputSchema.extend({
    strategyId: CreateBotInputSchema.shape.strategyId.refine(
      (id) => !id || ctx.strategies.has(id),
      "Strategy not found",
    ),
    name: CreateBotInputSchema.shape.name.refine(
      (n) => !ctx.takenNames.has(n.trim().toLowerCase()),
      "A bot with this name already exists",
    ),
    accountId: CreateBotInputSchema.shape.accountId.superRefine((id, c) => {
      if (!id) return;
      const opt = ctx.accounts.get(id);
      if (!opt) c.addIssue({ code: "custom", message: "Account not available — pick another one" });
      else if (opt.disabledReason) c.addIssue({ code: "custom", message: opt.disabledReason });
    }),
    mode: z.enum(["live", "paper"]),
    marketIds: z.array(z.string()).min(Math.max(1, sel.min), minMsg).max(sel.max, maxMsg),
    params: strategy ? buildParamsSchema(strategy.params) : z.record(z.string(), z.unknown()),
    risk: RiskSchema,
    // Mock ids are not uuids: any id, as long as the group still exists (deleted while the wizard was open).
    groupId: z
      .string()
      .optional()
      .refine((id) => !id || !ctx.groups || ctx.groups.has(id), "Group no longer exists — pick another one"),
  }).superRefine((v, c) => {
    // Runs even when fields failed: read amounts defensively (unparsable → reported by the field).
    const minOrder = fromDec(minOrderFor(v.marketIds, ctx));
    const opt = ctx.accounts.get(v.accountId);
    const budget = tryParseDec(v.initialBudget);
    // The account decides the mode: a live bot needs a live account, a paper bot a paper one.
    if (opt && opt.account.kind !== v.mode) {
      c.addIssue({
        code: "custom",
        path: ["accountId"],
        message:
          v.mode === "live" ? "Pick a Polymarket account for a live bot" : "Pick a paper account for a paper bot",
      });
    }
    if (budget === null) {
      // reported by initialBudget
    } else if (opt && !opt.disabledReason && budget > fromDec(opt.unallocated)) {
      c.addIssue({
        code: "custom",
        path: ["initialBudget"],
        message: `Exceeds the account's unallocated balance (${formatMoney(opt.unallocated)})`,
      });
    } else if (budget < minOrder) {
      c.addIssue({
        code: "custom",
        path: ["initialBudget"],
        message: `Too small to place an order — minimum is ${formatMoney(minOrder)}`,
      });
    }
    const maxOrder = tryParseDec(v.risk?.maxOrderUsd);
    if (maxOrder !== null && maxOrder < minOrder) {
      c.addIssue({
        code: "custom",
        path: ["risk", "maxOrderUsd"],
        message: `Below the ${formatMoney(minOrder)} minimum order of the selected markets`,
      });
    }
  });
}

/** Resolver that rebuilds the schema for the currently selected strategy on every validation. */
export const wizardResolver: Resolver<WizardValues, WizardContext> = (values, context, options) => {
  if (!context) throw new Error("wizardResolver needs a context");
  const schema = buildWizardSchema(values.strategyId, context) as unknown as z.ZodType<WizardValues, WizardValues>;
  return zodResolver(schema)(values, context, options);
};

/**
 * Input of `bots.create` from validated values (the resolver's output is already trimmed; trim again for safety).
 * `groupId` stays out: it is an option of the call, not part of the bot's settings.
 */
export function toCreateInput(v: WizardValues): CreateBotInput {
  return {
    name: v.name.trim(),
    accountId: v.accountId,
    initialBudget: v.initialBudget.trim(),
    strategyId: v.strategyId,
    marketIds: v.marketIds,
    params: v.params,
    risk: v.risk,
    ...(v.promotedFrom ? { promotedFrom: v.promotedFrom } : {}),
  };
}

/** Variables of the wizard's create call; the direct submit and the confirm dialog both build them here. */
export interface CreateBotVars {
  input: CreateBotInput;
  start: boolean;
  groupId?: string;
  confirmKillSwitch?: true;
}

export function createBotVars(v: WizardValues, start: boolean, confirmKillSwitch = false): CreateBotVars {
  return {
    input: toCreateInput(v),
    start,
    ...(v.groupId ? { groupId: v.groupId } : {}),
    ...(confirmKillSwitch ? { confirmKillSwitch: true as const } : {}),
  };
}

/* ---------------------------------------------------------------- initial values */

export function blankValues(
  strategy: StrategyManifest | undefined,
  accountId: string,
  risk: BotRisk = DEFAULT_RISK,
  mode: BotMode = "live",
): WizardValues {
  return {
    strategyId: strategy?.id ?? "",
    marketIds: strategy ? autoMarkets(strategy) : [],
    params: strategy ? defaultParams(strategy.params) : {},
    name: "",
    mode,
    accountId,
    initialBudget: "",
    risk: structuredClone(risk),
  };
}

/** A strategy with exactly one market and a 1..1 selection needs no choice. */
export function autoMarkets(strategy: StrategyManifest): string[] {
  return strategy.markets.length === 1 && strategy.marketSelection.min >= 1 ? [strategy.markets[0].id] : [];
}

export function uniqueCopyName(name: string, taken: Set<string>): string {
  let candidate = `${name} (copy)`;
  for (let i = 2; taken.has(candidate.toLowerCase()); i++) candidate = `${name} (copy ${i})`;
  return candidate;
}

/**
 * Clone: everything from the source bot, name `<name> (copy)`, budget re-confirmed, account cleared when it can't back
 * a new bot or is of another mode. Params are mapped onto the current manifest (unknown keys dropped).
 * `mode` defaults to the source's; promoting a paper bot (`mode` = live) records `promotedFrom`.
 */
export function cloneValues(
  bot: Bot,
  strategy: StrategyManifest | undefined,
  ctx: WizardContext,
  mode: BotMode = bot.mode,
): WizardValues {
  const known = new Set(strategy?.markets.map((m) => m.id) ?? []);
  const params = strategy
    ? {
        ...defaultParams(strategy.params),
        ...Object.fromEntries(
          strategy.params.filter((p) => p.key in bot.params).map((p) => [p.key, bot.params[p.key]]),
        ),
      }
    : { ...bot.params };
  const opt = ctx.accounts.get(bot.accountId);
  return {
    strategyId: strategy ? bot.strategyId : "",
    marketIds: bot.marketIds.filter((id) => known.has(id)),
    params,
    name: uniqueCopyName(bot.name, ctx.takenNames),
    mode,
    accountId: opt && !opt.disabledReason && opt.account.kind === mode ? bot.accountId : "",
    initialBudget: "",
    risk: structuredClone(bot.risk),
    ...(bot.mode === "paper" && mode === "live" ? { promotedFrom: bot.id } : {}),
  };
}
