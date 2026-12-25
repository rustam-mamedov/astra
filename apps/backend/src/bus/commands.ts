/**
 * Engine commands: one zod schema per `type`. The api validates the payload before `XADD`,
 * the engine validates it again after reading (the stream is a trust boundary for replays / claims).
 */
import { z } from "zod";
import {
  AccountCredentialsInputSchema,
  BotRiskSchema,
  CreateBotInputSchema,
  CreatePaperAccountInputSchema,
  PaperTransferInputSchema,
  PositiveDec,
} from "@astra/shared";

const id = z.string().min(1).max(128);

export const ChannelSchema = z
  .string()
  .regex(/^(prices|notifications|activity|system|bot:[\w-]{1,64}(:logs)?|account:[\w-]{1,64})$/, "Unknown channel");

export const BotSettingsInputSchema = z.object({
  params: z.record(z.string(), z.unknown()),
  marketIds: z.array(z.string().min(1)).max(500),
  risk: BotRiskSchema,
});

/** Events per `evt.relay` command. */
export const RELAY_BATCH_MAX = 100;

export const COMMAND_SCHEMAS = {
  /** Api → engine → `astra:evt`: publishes an event caused by an api-owned write with the engine seq. */
  "evt.relay": z.object({
    channel: ChannelSchema,
    event: z.looseObject({ type: z.string().min(1) }),
    /** Further events of the same channel, published in order after `event` (one round trip for a batch). */
    more: z
      .array(z.looseObject({ type: z.string().min(1) }))
      .max(RELAY_BATCH_MAX - 1)
      .optional(),
  }),

  "account.testConnection": z.object({ input: AccountCredentialsInputSchema, accountId: id.optional() }),
  "account.create": z.object({ input: AccountCredentialsInputSchema, verificationId: id }),
  "account.updateCredentials": z.object({ accountId: id, input: AccountCredentialsInputSchema, verificationId: id }),
  "account.setupApprovals": z.object({ accountId: id }),
  "account.rename": z.object({ accountId: id, name: z.string().trim().min(1).max(40) }),
  "account.sync": z.object({ accountId: id }),
  "account.delete": z.object({ accountId: id }),
  /** The command id (= Idempotency-Key) is the `paper_ledger.op_id`; replies carry `accountId`. */
  "account.createPaper": z.object({ input: CreatePaperAccountInputSchema }),
  "account.paperDeposit": z.object({ accountId: id, input: PaperTransferInputSchema }),
  "account.paperWithdraw": z.object({ accountId: id, input: PaperTransferInputSchema }),

  "bot.create": z.object({
    input: CreateBotInputSchema,
    start: z.boolean(),
    confirmKillSwitch: z.boolean().optional(),
  }),
  "bot.start": z.object({ botId: id, confirmKillSwitch: z.boolean().optional() }),
  "bot.pause": z.object({ botId: id }),
  "bot.resume": z.object({ botId: id, confirmKillSwitch: z.boolean().optional() }),
  "bot.stop": z.object({ botId: id, mode: z.enum(["pause", "close"]) }),
  "bot.rename": z.object({ botId: id, name: z.string().trim().min(1).max(48) }),
  "bot.updateSettings": z.object({ botId: id, input: BotSettingsInputSchema }),
  "bot.topUp": z.object({ botId: id, amount: PositiveDec }),
  "bot.withdraw": z.object({ botId: id, amount: PositiveDec }),
  "bot.archive": z.object({ botId: id, withdrawRemaining: z.boolean() }),
  "bot.unarchive": z.object({ botId: id }),
  "bot.closePosition": z.object({ botId: id, positionId: id }),
  "bot.cancelOrder": z.object({ botId: id, orderId: id }),

  "system.activateKillSwitch": z.object({ closePositions: z.boolean() }),
  "system.dismissKillSwitch": z.object({}),
} as const;

export type CommandType = keyof typeof COMMAND_SCHEMAS;
export type CommandPayload<T extends CommandType> = z.infer<(typeof COMMAND_SCHEMAS)[T]>;

export const isCommandType = (t: string): t is CommandType => Object.hasOwn(COMMAND_SCHEMAS, t);

/** Internal or effect-free commands kept out of `command_log` (the Redis reply cache still applies). */
export const UNJOURNALED_COMMANDS: ReadonlySet<CommandType> = new Set(["evt.relay", "account.testConnection"]);

/**
 * Commands that only take risk off. They must work while Postgres does not: they wait for `command_log` for
 * `RISK_REDUCING_LOOKUP_MS` at most and then run without it. The log keeps a repeated id from running twice, and a
 * repeat of one of these pauses or cancels what is already paused or cancelled.
 */
export const RISK_REDUCING_COMMANDS: ReadonlySet<CommandType> = new Set([
  "system.activateKillSwitch",
  "bot.pause",
  "bot.stop",
  "bot.cancelOrder",
]);
export const RISK_REDUCING_LOOKUP_MS = 250;

/** Commands whose payload carries secrets: transit-encrypted in the stream, never logged, XDEL'ed. */
export const SECRET_COMMANDS: ReadonlySet<CommandType> = new Set([
  "account.testConnection",
  "account.create",
  "account.updateCredentials",
]);

/** Non-default deadlines. */
export const COMMAND_DEADLINES_MS: Partial<Record<CommandType, number>> = {
  // Five steps of up to 15 s each (the wallet step can read twice) plus the lock wait.
  "account.testConnection": 90_000,
  // Relayer submit (up to 10 "wallet busy" retries) + the 60 s confirmation wait + the allowance update.
  "account.setupApprovals": 150_000,
  "system.activateKillSwitch": 30_000,
  "bot.stop": 30_000,
  "evt.relay": 5_000,
};
