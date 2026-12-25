import type { StrategyManifest } from "@astra/shared";
import { catalogStrategyMarket, FAV_MARKETS, MM_MARKETS, SERIES, seriesMarket } from "./markets";

export const MOMENTUM_ID = "crypto-updown-momentum";
export const SPREAD_MM_ID = "spread-market-maker";
export const FAVORITES_ID = "favorite-near-resolution";

const MOMENTUM_DESCRIPTION = `
Trades Polymarket's recurring **15-minute crypto Up/Down** markets. Each window asks a simple question —
will the asset close the 15 minutes higher (**Up**) or lower (**Down**) than it opened?

### How it works
1. The bot follows every selected series and rolls over to the next window automatically.
2. During the last \`entryWindowSec\` seconds of a window it measures the asset's move over the last \`lookbackSec\` seconds.
3. If the move is at least \`minMovePct\`, it buys the outcome in the direction of the move — but only while that outcome costs no more than \`maxEntryPrice\`.
4. A resting **take-profit** order is placed at \`takeProfitPrice\`; otherwise the position is held to resolution and redeemed automatically.

### When it works well
- Trending, liquid sessions where late-window moves tend to persist.
- BTC and ETH series have the deepest books; SOL and XRP move more but fill worse.

### Risks
- A reversal in the final seconds turns an 85¢ entry into a total loss of the stake — size with \`orderSizeUsd\` and keep a stop-loss.
- Fees are charged on every fill; very high entry prices leave little edge after fees.
`.trim();

const SPREAD_MM_DESCRIPTION = `
A passive **market maker** for a single liquid binary market. It keeps a bid and an ask around the mid
price and earns the spread when both sides fill.

### How it works
- Quotes \`orderSizeShares\` on each side, \`spreadCents\` apart, and re-quotes every \`refreshIntervalSec\` seconds as the mid moves.
- The ask is only quoted from inventory it already holds — the bot never shorts.
- With **inventory skew** on, quotes lean away from the side it is long, so inventory mean-reverts toward zero.
- Bidding pauses once inventory reaches \`maxInventoryShares\`.

### When it works well
- Range-bound markets with steady two-sided flow (macro and long-dated crypto questions).

### Risks
- **Adverse selection:** news moves the price through your quotes and you end up holding the wrong side.
- Inventory is marked to market, so a trending market shows as unrealized loss until it mean-reverts or resolves.
`.trim();

const FAVORITES_DESCRIPTION = `
Buys the **heavy favorite** shortly before a market resolves and holds it to redemption — collecting
the last few cents between the market price and $1.

### How it works
- Scans the selected markets and considers only those resolving within \`maxHoursToResolution\` hours.
- Enters when an outcome trades at or above \`minProbability\`, up to \`maxPositionUsd\` per market.
- With **Favorite only** it buys just the leading outcome; **Any above threshold** also buys a heavy underdog's "No".
- If the held outcome falls below \`exitBelowPrice\`, the position is sold at market to cap the loss.

### When it works well
- Sports and scheduled political or crypto-price markets where the outcome is nearly decided late.

### Risks
- Returns are small per trade while a single upset costs most of the stake — win rate must stay very high.
- Capital is locked until resolution; redemption can take several minutes after the event ends.
`.trim();

/** The three demo strategies. `now` fixes the endDate of non-series markets. */
export function buildStrategies(now: number): StrategyManifest[] {
  return [
    {
      id: MOMENTUM_ID,
      name: "Crypto Up/Down Momentum",
      version: "1.2.0",
      platform: "polymarket",
      description: MOMENTUM_DESCRIPTION,
      markets: SERIES.map(seriesMarket),
      marketSelection: { min: 1, max: 4 },
      params: [
        {
          key: "entryWindowSec",
          label: "Entry window",
          description: "Only enter during the last N seconds of a window.",
          type: "duration",
          default: 180,
          min: 60,
          max: 600,
          step: 30,
          required: true,
        },
        {
          key: "lookbackSec",
          label: "Lookback",
          description: "Period over which the asset move is measured.",
          type: "duration",
          default: 180,
          min: 60,
          max: 600,
          step: 30,
          required: true,
        },
        {
          key: "minMovePct",
          label: "Min move",
          description: "Minimum asset move over the lookback to trigger an entry.",
          type: "percent",
          default: "0.3",
          min: "0.05",
          max: "2",
          step: "0.05",
          required: true,
        },
        {
          key: "maxEntryPrice",
          label: "Max entry price",
          description: "Never pay more than this for the outcome.",
          type: "price",
          default: "0.85",
          min: "0.5",
          max: "0.99",
          step: "0.01",
          required: true,
        },
        {
          key: "orderSizeUsd",
          label: "Order size",
          description: "Stake per entry.",
          type: "usd",
          default: "10",
          required: true,
        },
        {
          key: "takeProfitPrice",
          label: "Take profit",
          description: "Resting sell price for an open position.",
          type: "price",
          default: "0.97",
          min: "0.5",
          max: "0.999",
          step: "0.01",
          required: true,
        },
        {
          key: "maxEntriesPerMarket",
          label: "Max entries per window",
          description: "Entries allowed per 15-minute window.",
          type: "integer",
          default: 1,
          min: 1,
          max: 5,
          required: true,
        },
      ],
    },
    {
      id: SPREAD_MM_ID,
      name: "Spread Market Maker",
      version: "1.0.0",
      platform: "polymarket",
      description: SPREAD_MM_DESCRIPTION,
      markets: MM_MARKETS.map((c) => catalogStrategyMarket(c, now)),
      marketSelection: { min: 1, max: 1 },
      params: [
        {
          key: "spreadCents",
          label: "Spread",
          description: "Distance between bid and ask, in cents.",
          type: "number",
          default: "2",
          min: "0.5",
          max: "10",
          step: "0.5",
          required: true,
        },
        {
          key: "orderSizeShares",
          label: "Quote size",
          description: "Shares quoted on each side.",
          type: "integer",
          default: 50,
          min: 5,
          max: 1000,
          required: true,
        },
        {
          key: "maxInventoryShares",
          label: "Max inventory",
          description: "Stop bidding once inventory reaches this many shares.",
          type: "integer",
          default: 500,
          min: 10,
          max: 10000,
          required: true,
        },
        {
          key: "refreshIntervalSec",
          label: "Refresh interval",
          description: "How often quotes are re-priced.",
          type: "duration",
          default: 15,
          min: 5,
          max: 300,
          step: 5,
          required: true,
        },
        {
          key: "inventorySkew",
          label: "Inventory skew",
          description: "Lean quotes against current inventory.",
          type: "boolean",
          default: true,
        },
      ],
    },
    {
      id: FAVORITES_ID,
      name: "Favorite Near Resolution",
      version: "1.0.0",
      platform: "polymarket",
      description: FAVORITES_DESCRIPTION,
      markets: FAV_MARKETS.map((c) => catalogStrategyMarket(c, now)),
      marketSelection: { min: 1, max: 20 },
      params: [
        {
          key: "minProbability",
          label: "Min probability",
          description: "Enter only when the outcome trades at or above this price.",
          type: "price",
          default: "0.92",
          min: "0.8",
          max: "0.99",
          step: "0.01",
          required: true,
        },
        {
          key: "maxHoursToResolution",
          label: "Max hours to resolution",
          description: "Ignore markets resolving later than this.",
          type: "integer",
          default: 24,
          min: 1,
          max: 168,
          required: true,
        },
        {
          key: "maxPositionUsd",
          label: "Max position",
          description: "Maximum stake per market.",
          type: "usd",
          default: "25",
          required: true,
        },
        {
          key: "exitBelowPrice",
          label: "Exit below",
          description: "Sell at market if the held outcome drops below this price.",
          type: "price",
          default: "0.8",
          min: "0.3",
          max: "0.95",
          step: "0.01",
          required: true,
        },
        {
          key: "sideSelection",
          label: "Side selection",
          description: "Which outcomes qualify for entry.",
          type: "enum",
          default: "favorite_only",
          options: [
            { value: "favorite_only", label: "Favorite only" },
            { value: "any_above_threshold", label: "Any above threshold" },
          ],
          required: true,
        },
      ],
    },
  ];
}
