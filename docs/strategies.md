# Writing a strategy

A strategy is one TypeScript class that receives events and places orders. The same class runs live, on paper, in simulation and in a backtest. It never talks to the network, the database or the clock directly.

The strategies in this repository are real, readable examples of the SDK. They are not investment advice and nothing here says that they earn money.

| Strategy                                                                                           | Read it to see                                                           |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [favorite-near-resolution](../apps/backend/src/strategies/favorite-near-resolution/1.0.0/index.ts) | The simplest one: a timer, one entry order, one exit order, retry delays |
| [spread-market-maker](../apps/backend/src/strategies/spread-market-maker/1.0.0/index.ts)           | Resting orders, replacing quotes, ignoring your own orders in the book   |
| [crypto-updown-momentum](../apps/backend/src/strategies/crypto-updown-momentum/1.2.0/index.ts)     | A market series, external prices, partial fills, four released versions  |

The market lists of the examples were fixed when the version was released, and most of these markets end. Series such as "BTC Up or Down" continue.

## A complete example

This strategy buys an outcome once per market when its ask price is low enough:

```ts
import { priceToCents, type StrategyManifest } from "@astra/shared";
import type {
  BookEvent,
  OrderUpdate,
  Price,
  StrategyContext,
  StrategyDefinition,
  StrategyInstance,
  Usd,
} from "../../../engine/strategy-sdk/index.js";

interface Params {
  maxPrice: Price;
  stakeUsd: Usd;
}

const manifest: StrategyManifest = {
  id: "buy-the-dip",
  name: "Buy the Dip",
  version: "1.0.0",
  platform: "polymarket",
  description: "Buys an outcome once when it is offered at or below a price.",
  markets: [
    // `id` is the condition id of the market.
    {
      id: "0x0000000000000000000000000000000000000000000000000000000000000001",
      kind: "market",
      title: "Example market",
      category: "Crypto",
      endDate: "2030-01-01T00:00:00.000Z",
      outcomes: ["Yes", "No"],
    },
  ],
  marketSelection: { min: 1, max: 1 },
  params: [
    {
      key: "maxPrice",
      label: "Max price",
      description: "Buy at or below this price.",
      type: "price",
      default: "0.3",
      min: "0.01",
      max: "0.99",
      step: "0.01",
      required: true,
    },
    {
      key: "stakeUsd",
      label: "Stake",
      description: "Amount per market.",
      type: "usd",
      default: "10",
      min: "1",
      required: true,
    },
  ],
};

class BuyTheDip implements StrategyInstance {
  private readonly tried = new Set<string>();

  constructor(private readonly ctx: StrategyContext<Params>) {}

  onBook(ev: BookEvent): void {
    const { maxPrice, stakeUsd } = this.ctx.params;
    const ask = ev.book.bestAsk;
    if (ask === null || ask > maxPrice) return;
    if (this.tried.has(ev.marketId) || this.ctx.position(ev.tokenId)) return;

    this.tried.add(ev.marketId);
    this.ctx.place({ tokenId: ev.tokenId, side: "BUY", type: "MARKET", tif: "FAK", price: ask, amount: stakeUsd });
    this.ctx.log("INFO", "STRATEGY", `Buying at ${priceToCents(ask)}`);
  }

  onOrderUpdate(ev: OrderUpdate): void {
    if (ev.status === "rejected") this.ctx.log("WARN", "STRATEGY", `Not bought: ${ev.reason ?? "unknown"}`);
  }
}

const strategy: StrategyDefinition<Params> = { manifest, create: (ctx) => new BuyTheDip(ctx) };
export default strategy;
```

All callbacks and context methods are documented in [types.ts](../apps/backend/src/engine/strategy-sdk/types.ts).

## Rules

- **Everything is synchronous.** There is no `await`. `place()` returns an id, and the result arrives in `onOrderUpdate` and `onFill`.
- **Be quick.** A callback has 0.5 ms. An exception, or 100 slow callbacks in a row, stops the bot.
- **Numbers are `bigint`.** Prices, shares and USD have 6 decimals, so `500_000n` is a price of 0.50. Reference prices from feeds have 8. Use the helpers in [decimal.ts](../packages/shared/src/decimal.ts) and choose the rounding yourself.
- **Use `ctx.now()`, `ctx.random()` and `ctx.setTimer()`.** With `Date.now()` or `setTimeout()` a backtest gives wrong results.
- **Expect rejections.** The [risk gate](../apps/backend/src/engine/risk/gate.ts) can refuse every order. Wait before you try again.
- **Expect partial fills**, and that bought shares cannot be sold for a few seconds.
- **Expect a restart.** A bot that resumes gets a new object with empty fields. Read `ctx.position()` and `ctx.openOrders()` in `onStart`. The simplest example shows this.
- **Watch `onDataStale`.** Orders for a market with stale data are refused.
- **Import only** the SDK, `@astra/shared` and files of the same directory. ESLint checks this.

## Parameters

The manifest describes the parameters. The dashboard builds its form from it, and the engine validates the values before `create` is called, so `ctx.params` is typed and complete. The supported types are defined in [strategy.ts](../packages/shared/src/strategy.ts), the parser in [params.ts](../apps/backend/src/engine/strategy-sdk/params.ts).

## Tests

[testing.ts](../apps/backend/src/engine/strategy-sdk/testing.ts) contains a fake context with a manual clock, scripted books and a small risk gate:

```ts
import { expect, it } from "vitest";
import { HARNESS_EPOCH, StrategyHarness, makeMarket, usdOf } from "../../../engine/strategy-sdk/testing.js";
import strategy from "./index.js";

it("buys once at or below the maximum price", () => {
  const market = makeMarket({ marketId: "m", endDate: HARNESS_EPOCH + 3_600_000 });
  const h = new StrategyHarness(strategy, { markets: [market], cash: "100" }).start();
  h.setBook("m:Yes", { bid: "0.35", ask: "0.36" });
  expect(h.placed).toHaveLength(0);

  h.setBook("m:Yes", { bid: "0.28", ask: "0.29" });
  h.setBook("m:Yes", { bid: "0.27", ask: "0.28" });
  expect(h.placed.map((p) => p.intent.amount)).toEqual([usdOf("10")]);
});
```

```sh
pnpm --filter @astra/backend exec vitest run --project unit src/strategies
```

## Register a version

1. Put the file in `apps/backend/src/strategies/<id>/<version>/index.ts`. The directory names must match the manifest.
2. Add it to the table in [registry.ts](../apps/backend/src/strategies/registry.ts). The manifest is checked when the process starts.
3. Create a bot in the dashboard. Use a paper account first.

**Do not edit a released version.** A bot is tied to the version it was created with. For a change, copy the directory, raise the version and register it next to the old one. A bot moves to a new version by being cloned.

Before you delete a version, make sure that no bot uses it. [pin-strategy-versions.ts](../apps/backend/src/scripts/pin-strategy-versions.ts) writes the used versions to `pinned-versions.json`, and a test fails if one of them is missing.

## Backtest

```sh
pnpm --filter @astra/backend backtest demo                                            # synthetic data, needs nothing
pnpm --filter @astra/backend backtest run --records session.ndjson --strategy my-strategy --market <id>
pnpm --filter @astra/backend backtest fetch --asset btc --from 2026-09-01 --to 2026-09-15
pnpm --filter @astra/backend backtest run --asset btc --from 2026-09-01 --to 2026-09-15 --params '{"minMovePct":"0.2"}'
pnpm --filter @astra/backend backtest sweep --asset btc --from 2026-09-01 --to 2026-09-15 --holdout 4
```

`demo` runs the included strategies. `run --records` accepts any registered strategy. [record-market-data.ts](../apps/backend/src/scripts/record-market-data.ts) records a session. `fetch` and `sweep` work with the 15-minute series and `crypto-updown-momentum`; `fetch` needs an API key of the paid data provider Telonex in `TELONEX_API_KEY`. `--help` lists all options.

A backtest is optimistic by default. Set `--latency-ms`, and read in [DEC-049](decisions.md#dec-049) what is left out.
