# Astra

Astra runs trading bots on [Polymarket](https://polymarket.com), a prediction market. It is a self-hosted engine with a web dashboard: you write a strategy as one TypeScript class, and the same code runs in a backtest, on paper and with real money.

![Overview page: total equity, PnL and the list of bots](docs/images/overview-dark.png)

_Every screenshot here shows the built-in demo. The accounts, balances, trades and results are synthetic, also where the page says "Live"._

> **Risk.** Astra can place real orders. You can lose money through a bad strategy, a bug or an outage. The included strategies are examples, not advice, and nothing here claims that they are profitable. This project is not affiliated with Polymarket. Check that you are allowed to trade there. The engine asks Polymarket about the server's location and sends no live orders unless the answer is yes.

## What it does

- **Runs many bots side by side.** Each bot has its own capital, parameters, trading schedule and stop-loss. Several bots can share one exchange account.
- **Four modes, one engine.** Live, paper, simulation and backtest use the same strategies, risk checks, order routing and accounting.
- **Checks every order** against cash, exposure, position limits, market state and data freshness before it leaves. A kill switch pauses everything and cancels all orders.
- **Shows what happens in real time.** Equity curves, orders, fills, positions and logs, a comparison of up to five bots, and a leaderboard.
- **Recovers.** After a crash or a lost connection the engine compares its state with the exchange before it trades again.

## Try it

You need Node.js 24 or newer and [pnpm](https://pnpm.io) (`corepack enable` or `npm install -g pnpm`). No exchange account is needed for any of this.

### The dashboard, in the browser only

```sh
git clone https://github.com/rustam-mamedov/astra.git
cd astra
pnpm install
pnpm dev
```

Open http://localhost:5173 and sign in as `admin` with the password `astra`. A simulator inside the page generates markets, prices and fills. To see how problems look, go to **Settings → Demo data**, choose _With incidents_ and reset the data.

### The real engine with a simulated exchange

This starts Postgres, Redis, the api and the engine. The bots trade in a generated market session that repeats. Docker must be running.

```sh
pnpm demo:stack    # wait for "SIM STACK READY"
pnpm demo:ui       # in a second terminal
```

Open http://localhost:5173 and sign in as `admin` / `astra`. Ctrl+C stops the stack and removes its containers.

### A backtest

```sh
pnpm backtest demo
```

It runs a strategy over a generated session and prints its log and result in about two seconds. No network, database or account is used. The session is synthetic, so the result says nothing about how the strategy would do on the market. The two warnings `not enough balance / allowance` in the log are expected: as on the real exchange, bought shares cannot be sold until the trade settles, and the strategy tries again.

## Screenshots

Synthetic demo data, as above.

**A bot.** Equity, open positions and orders, and the controls to pause, stop or close it.

![Bot page with the equity curve, key figures and positions](docs/images/bot-dark.png)

**When something is wrong.** The demo data _With incidents_ has a balance that does not match the bots, rejected credentials and a bot stopped by an error. The overview collects them in one list.

![Overview with a balance mismatch banner and a list of six problems](docs/images/alerts-dark.png)

| Comparison of bots                                                                      | Creation wizard                                                             |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| ![Equity curves and figures of several bots side by side](docs/images/compare-dark.png) | ![Strategy parameters in the creation wizard](docs/images/wizard-light.png) |
| **Leaderboard**                                                                         | **Overview, light theme**                                                   |
| ![Bots ranked by return with their key figures](docs/images/leaderboard-light.png)      | ![Overview page in the light theme](docs/images/overview-light.png)         |

## How it works

```mermaid
flowchart LR
  UI["Dashboard<br/>React"] <--> API["api<br/>HTTP, socket.io"]
  API <-- "commands, events" --> R[("Redis")]
  R <--> ENG
  API --> PG[("Postgres")]
  subgraph engine
    ENG["engine thread<br/>books, strategies, risk, accounting"]
    EX["execution workers<br/>sign, journal, send"]
    IO["io worker"]
    PV["paper venue"]
    ENG <--> EX
    ENG --> IO
    EX <--> PV
  end
  IO --> PG
  EX <--> PM["Polymarket"]
  PM -- "market data, fills" --> ENG
```

The engine makes all decisions on one thread. A market update is parsed, applied to the order book and passed to the strategies in one synchronous step. Signing, network and database work happen on other threads. [docs/architecture.md](docs/architecture.md) follows an order from the strategy to the ledger.

## Engineering decisions

The parts that were hardest to get right. [docs/decisions.md](docs/decisions.md) has the full reasoning.

- **An unknown order outcome is not a failure.** If a request was sent and no answer came back, the order may exist. The engine never signs a replacement. It may send the same bytes again, which cannot create a second order, and then looks the order up by its hash while the money stays reserved. [executor.ts](apps/backend/src/engine/execution/executor.ts), [DEC-025](docs/decisions.md#dec-025)
- **Every signed order is on disk before it is on the wire.** A crash between sending and saving would leave an order that nobody knows about. The journal makes it possible to find it at the next start. [journal.ts](apps/backend/src/engine/execution/journal.ts), [DEC-023](docs/decisions.md#dec-023)
- **The books balance exactly.** Money is a `bigint` in millionths of a dollar, never a float. Cash, positions and profit satisfy one equation without a tolerance, checked by a property test and at run time. [book.ts](apps/backend/src/engine/accounting/book.ts), [accounting.property.test.ts](apps/backend/src/engine/accounting/accounting.property.test.ts)
- **A command runs at most once.** The browser may retry and the engine may restart in the middle. A repeated command gets the first answer, and an interrupted one is reported instead of being run again. [command-consumer.ts](apps/backend/src/bus/command-consumer.ts), [DEC-009](docs/decisions.md#dec-009)
- **Reducing risk does not depend on the database.** Pause, stop, cancel and the kill switch act in memory first and work while Postgres hangs. Starting a bot commits first. [commands.ts](apps/backend/src/engine/bots/commands.ts), [command-consumer.ts](apps/backend/src/bus/command-consumer.ts)
- **Paper trading is not a shortcut.** Paper orders are signed, sent over HTTP to a local venue, queued behind the real order book and reconciled like live ones. Live trading goes first: paper work runs in short slices (20 µs, or one task if it takes longer), and live events are handled in between. [paper-lane.ts](apps/backend/src/engine/core/paper-lane.ts), [DEC-047](docs/decisions.md#dec-047)
- **A backtest drives the production engine** with a virtual clock instead of a second implementation of the rules. [host.ts](apps/backend/src/backtest/host.ts), [DEC-049](docs/decisions.md#dec-049)

## A strategy

```ts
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
  }
}
```

[docs/strategies.md](docs/strategies.md) has the complete file, its test and the rules. Three strategies are included as [examples](apps/backend/src/strategies).

## Tests

```sh
pnpm check       # formatting, lint, types, unit tests, build; no Docker
pnpm test        # adds integration and end-to-end tests; needs Docker
```

- **Property tests** run seeded random sequences: fills, reversals and market resolutions against the accounting, orders and trades against the simulated exchange.
- **Integration tests** use real Postgres and Redis in containers.
- **End-to-end tests** start the api and the engine against the simulated exchange. One of them restarts the engine in the middle of trading while the exchange keeps filling its orders, and checks that every fill is booked once.
- **Browser tests** drive the dashboard with Playwright against the real api and engine and a simulated exchange.

CI runs all of them for every pull request and every push to `main`.

There is also a latency benchmark: 20 bots, 300 tokens, 1000 market frames per second and a simulated exchange on the same machine. On an Apple M4 Pro the median time from a market frame to finished strategy callbacks was about 0.015 ms, and from an accepted order to its signed request on the socket 0.5 to 0.6 ms (p99 0.9 to 1.6 ms, three runs). The network and the exchange are not part of these numbers. [docs/benchmarks.md](docs/benchmarks.md) has the conditions and all results, including a check that failed once.

## Run it yourself

- [apps/backend/README.md](apps/backend/README.md): the backend on your machine, for development.
- [deploy/README.md](deploy/README.md): Docker Compose on a server, with HTTPS.

Start with a paper account.

## Limitations

- One exchange, one operator, one engine instance. There is no hot standby.
- Paper and backtest fills are estimates. They model the queue and the taker delay, but not the effect of your own orders on the market.
- The order journal survives a crash of the process, not a power loss of the machine.
- Backups of the database are up to you.

More in [Known limits](docs/architecture.md#known-limits).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the setup and the checks, and [SECURITY.md](SECURITY.md) for reporting vulnerabilities.

## License

[MIT](LICENSE)
