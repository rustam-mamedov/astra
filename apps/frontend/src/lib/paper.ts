import type { Account, Bot, BotMode, Market, Scope } from "@astra/shared";

/*
 * Client-side mode filters (DEC-047). The bots / accounts caches hold both modes; aggregates, alert counts and
 * pickers narrow them here. Alerts (sidebar count, Overview attention) are live-only: a paper problem never
 * raises the red count.
 */

/** `?create=paper` opens the create-paper-account dialog (command menu, empty states, wizard gate). */
export const CREATE_PAPER_PATH = "/accounts?create=paper";

export const accountScope = (a: Pick<Account, "kind">): Scope => a.kind;
export const botScope = (b: Pick<Bot, "mode">): BotMode => b.mode;

export function accountsOfScope<A extends Pick<Account, "kind" | "deleted">>(accounts: A[], scope: Scope): A[] {
  return accounts.filter((a) => !a.deleted && a.kind === scope);
}

export function botsOfScope<B extends Pick<Bot, "mode">>(bots: B[], scope: Scope): B[] {
  return bots.filter((b) => b.mode === scope);
}

/** Accounts that need attention — live only. */
export function accountAlerts<A extends Pick<Account, "kind" | "deleted" | "status">>(accounts: A[]): A[] {
  return accounts.filter((a) => !a.deleted && a.kind === "live" && a.status !== "connected");
}

/** Paper accounts with a problem, shown as a muted label in the Paper group; none while paper is turned off. */
export function paperAccountIssues<A extends Pick<Account, "kind" | "deleted" | "status">>(
  accounts: A[],
  paperEnabled: boolean,
): A[] {
  if (!paperEnabled) return [];
  return accounts.filter((a) => !a.deleted && a.kind === "paper" && a.status !== "connected");
}

/** Wizard `?target=live|paper`: the mode it opens with; anything else lets the wizard pick. */
export function parseTarget(raw: string | null): BotMode | undefined {
  return raw === "live" || raw === "paper" ? raw : undefined;
}

/**
 * Live | Paper switch visibility: shown while paper trading is on; when it is off, only if paper data
 * exists (then it says "Paper trading is turned off").
 */
export function scopeSwitchState(paperEnabled: boolean, hasPaperData: boolean): "on" | "off" | "hidden" {
  if (paperEnabled) return "on";
  return hasPaperData ? "off" : "hidden";
}

/** The market currently backing a series: its open market ending first, else the one that ended last. */
export function currentOfSeries(seriesId: string, markets: Market[]): Market | undefined {
  const ofSeries = markets.filter((m) => m.seriesId === seriesId);
  const open = ofSeries.filter((m) => m.status === "open").sort((a, b) => a.endDate.localeCompare(b.endDate));
  return open[0] ?? ofSeries.sort((a, b) => b.endDate.localeCompare(a.endDate))[0];
}

/** The market behind a bot's market id: the market itself, or the current market of a series. */
export function marketBehind(id: string, markets: Market[]): Market | undefined {
  return markets.find((m) => m.id === id) ?? currentOfSeries(id, markets);
}

const formatDelay = (ms: number) => (ms >= 1000 ? `${ms / 1000} s` : `${ms} ms`);

/**
 * Paper fill hint from the markets' `takerDelayMs`: "~150 ms taker delay", a range when the markets differ
 * ("~150 ms–3 s taker delay"); undefined when none of them holds taker orders (or it is unknown).
 */
export function takerDelayHint(delays: (number | undefined)[]): string | undefined {
  const known = delays.filter((ms): ms is number => ms !== undefined && ms > 0);
  if (known.length === 0) return undefined;
  const lo = Math.min(...known);
  const hi = Math.max(...known);
  return lo === hi ? `~${formatDelay(lo)} taker delay` : `~${formatDelay(lo)}–${formatDelay(hi)} taker delay`;
}
