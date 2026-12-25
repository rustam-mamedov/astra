import type { StrategyMarket } from "@astra/shared";

/**
 * Short recurring series for market making (DEC-040): each window is a fresh binary market
 * with a 1-tick book and steady two-sided flow, so a resting quote fills within minutes. `id` is the
 * Gamma series id (`btc-up-or-down-5m`); the engine rolls the bot over to the next window at every close.
 */
export const MM_SERIES: readonly StrategyMarket[] = [
  {
    id: "10684",
    kind: "series",
    title: "BTC Up or Down 5m",
    category: "Crypto",
    outcomes: ["Up", "Down"],
    recurrence: "5m",
  },
];
