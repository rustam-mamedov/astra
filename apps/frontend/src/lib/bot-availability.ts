import {
  getActionAvailability,
  isStopLossBreached,
  type Account,
  type ActionAvailability,
  type Bot,
  type BotAction,
  type Market,
} from "@astra/shared";

/** Stands in for an account that is not known yet; the server still checks the real one. */
const UNKNOWN_ACCOUNT = { status: "connected", deleted: false } as Account;

/**
 * What the operator can do with `bot` right now. `accounts` is undefined until the account list has loaded: the
 * account check is then left to the server, so a slow or failed list never disables Stop with "Account deleted".
 */
export function botActionAvailability(
  action: BotAction,
  bot: Bot,
  accounts: readonly Account[] | undefined,
  killSwitchActive: boolean,
  /** For `closePosition`: the position's market. */
  market?: Market,
): ActionAvailability {
  return getActionAvailability(
    action,
    {
      bot,
      account: accounts ? accounts.find((a) => a.id === bot.accountId) : UNKNOWN_ACCOUNT,
      openPositions: bot.metrics.openPositions,
      stopLossBreached: isStopLossBreached(bot),
      market,
    },
    killSwitchActive,
  );
}
