# Architecture

Astra runs trading bots on [Polymarket](https://polymarket.com) for one operator, with real money, on paper, or against recorded data. This document describes how the backend works and which file implements each part. The reasons behind the less obvious choices are in [decisions.md](decisions.md), referenced here as `DEC-NNN`.

## Processes

| Process    | Entry point                                            | Responsibility                                                                                         |
| ---------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `engine`   | [main.engine.ts](../apps/backend/src/main.engine.ts)   | Market data, strategies, orders, accounting, account sync. The only process that trades. One instance. |
| `api`      | [main.api.ts](../apps/backend/src/main.api.ts)         | HTTP API, login, socket.io fan-out, scheduled database jobs. Never talks to an exchange.               |
| `migrate`  | [main.migrate.ts](../apps/backend/src/main.migrate.ts) | Applies the SQL migrations and exits.                                                                  |
| `frontend` | [apps/frontend](../apps/frontend)                      | React single-page app. With `VITE_API_MODE=mock` it runs without a backend, on in-browser data.        |

Postgres is the durable store. Redis carries commands, events, sessions and short-lived snapshots; it is not a source of truth for trading state. Shared types, validation schemas and decimal arithmetic live in [packages/shared](../packages/shared/src).

```mermaid
flowchart LR
  UI["Browser (React)"] -- "HTTPS, socket.io" --> API["api"]
  API -- "reads" --> PG[("Postgres")]
  API -- "commands (Redis Stream)" --> RD[("Redis")]
  RD -- "replies, events, live values" --> API
  RD -- "commands" --> ENG
  ENG -- "replies, events, live values" --> RD

  subgraph E["engine process"]
    ENG["engine thread: books, strategies, risk gate, accounting"]
    EX["execution workers: sign, journal, HTTP"]
    IO["io worker: Postgres writes"]
    PV["paper venue worker: matching core"]
    ENG <--> EX
    ENG --> IO
    EX -- "loopback HTTP" --> PV
    PV -- "loopback WS" --> ENG
  end

  IO --> PG
  PV -- "own tables" --> PG
  EX -- "orders, cancels" --> PM["Polymarket CLOB"]
  PM -- "market and user WS" --> ENG
  REF["Reference prices (PolyBolt, Binance)"] --> ENG
```

## Threads

All decisions are made on one thread, the _engine thread_. A market frame is parsed, applied to the book and delivered to the strategies synchronously, with no `await` in between ([hub.ts](../apps/backend/src/engine/marketdata/hub.ts)). State that belongs to a bot therefore needs no locks, and a strategy never sees a half-applied update.

Work that would block this thread runs elsewhere:

- **Execution workers** ([pool.ts](../apps/backend/src/engine/execution/pool.ts), [worker.ts](../apps/backend/src/engine/execution/worker.ts)) sign orders, write the journal and own the HTTP connections. `EXECUTION_WORKERS=auto` means half of the cores, between 2 and 4. A request goes to the worker with the fewest unsigned requests, and ties go to the most recently used one. A bot stays on one worker while it has requests in flight, so its orders and cancels leave in order.
- **The io worker** ([io-worker.ts](../apps/backend/src/engine/persist/io-worker.ts)) is the only writer of trading state to Postgres.
- **The paper venue** ([worker.ts](../apps/backend/src/venues/paper/worker.ts)) runs the matching core for paper accounts. Paper orders also get their own execution worker.

After a live request, the worker and the engine thread keep their event loops spinning for `EXECUTION_SPIN_MS`, because waking a sleeping core costs more than the signature itself ([hot-loop.ts](../apps/backend/src/engine/execution/hot-loop.ts), DEC-030). Paper work on the engine thread runs in slices of 20 µs, or one task if it takes longer, and yields to live work in between ([paper-lane.ts](../apps/backend/src/engine/core/paper-lane.ts)).

A strategy callback that throws stops only its own bot. A callback over its time budget is logged, and a long streak of slow callbacks also stops the bot ([runtime.ts](../apps/backend/src/engine/bots/runtime.ts)).

## The life of an order

```mermaid
sequenceDiagram
  participant S as Strategy
  participant E as Engine thread
  participant W as Execution worker
  participant V as Venue
  participant P as Postgres (io worker)
  S->>E: place(intent) returns clientOrderId
  E->>E: risk gate, reserve cash
  E-)P: order row (pending_submit)
  E->>W: submit, after the rate limiter
  W->>W: sign, append to journal
  W-)E: signed (order hash, salt)
  W->>V: POST /orders
  alt answered
    V-->>W: per-order result
    W-)E: accepted or rejected
  else bytes sent, no answer
    W-)E: outcome unknown
    E->>V: resend of the same bytes, then GET by hash
  end
  V-)E: trade (user WS)
  E->>E: book fill: position, cash, PnL
  E-)P: trade, position, bot row
  E-)S: onFill, onOrderUpdate
```

1. **Intent.** `place()` returns a client order id at once. The result always arrives later as an event ([types.ts](../apps/backend/src/engine/strategy-sdk/types.ts)).
2. **Risk gate.** [gate.ts](../apps/backend/src/engine/risk/gate.ts) runs synchronously. An accepted order reserves cash or shares immediately ([reserves.ts](../apps/backend/src/engine/risk/reserves.ts)), so two orders placed in one callback cannot spend the same dollar.
3. **Batching and rate limit.** Orders placed in one callback leave together after it returns, up to 15 per request. The per-account limiter ([rate-limiter.ts](../apps/backend/src/engine/execution/rate-limiter.ts)) shares the venue budget fairly between bots and has a priority lane for cancels and closing sells. An order that waits longer than `ORDER_QUEUE_TIMEOUT_MS` is rejected.
4. **Sign, journal, send.** The worker signs the order and appends the exact body to a local file before the first byte leaves ([executor.ts](../apps/backend/src/engine/execution/executor.ts), [journal.ts](../apps/backend/src/engine/execution/journal.ts)). If the journal write fails, nothing is sent. The venue's order id is the EIP-712 hash of the order, so it is known before sending.
5. **Answer.** A refusal releases the reserve. An acceptance moves the order forward. An accepted cancel does not release anything yet: a match may have been faster, so the reserve stays until the venue has reported how much of the order was filled. The order state only moves forward, and it is derived from matched quantities, because the HTTP answer and the WebSocket events race each other ([orders.ts](../apps/backend/src/engine/bots/orders.ts)).
6. **Fill.** Only a trade from the user channel or from reconciliation changes money. It is booked once per trade and order. If its settlement later fails on chain, the booked deltas are reversed exactly, unless the market has been resolved in the meantime (see [Known limits](#known-limits)). The strategy receives the final `filled` update only after every matched share is booked, or after 10 seconds.

**Unknown outcomes.** If bytes left the process and no answer came back, the order may or may not exist. The engine never signs a replacement in this state. An order younger than one second is resent, byte for byte: the hash is the same, so the venue cannot create a second order. The same is true when the venue answers that the request timed out, which is retried once. After that the engine polls the order by its hash for 30 seconds. At the end of the window it cancels the order by id and asks once more. The order becomes `rejected` when the venue answers that it does not know it. While the venue cannot be reached, the order stays unknown and keeps its reserve (DEC-025).

## Money

All amounts are `bigint` with a fixed scale: 6 decimals for USD, shares, prices and ratios, 8 decimals for external reference prices. The strategy interface uses branded types, so a strategy cannot mix USD and shares by accident; the accounting works on plain `bigint` values. On the wire and in JSON they are decimal strings ([decimal.ts](../packages/shared/src/decimal.ts)). Every division names its rounding mode.

The venue's rounding rules were measured, not assumed: a taker fee is charged once per fill at its exact average price and truncated to 5 decimals ([fees.ts](../apps/backend/src/engine/accounting/fees.ts), [fills.ts](../apps/backend/src/engine/accounting/fills.ts), DEC-036, DEC-060).

For every bot this equation holds exactly, with no tolerance:

```
cash + Σ cost basis (open positions) + pending redemption = capital + realized PnL
```

[book.ts](../apps/backend/src/engine/accounting/book.ts) keeps it for fills, reversals, resolutions and redemptions. It follows that `total PnL = realized + unrealized` for any mark price. [metrics.ts](../apps/backend/src/engine/accounting/metrics.ts) checks the equation at run time and raises an alert if it is broken. A [property test](../apps/backend/src/engine/accounting/accounting.property.test.ts) checks it over random sequences of operations.

## Persistence and recovery

The engine's memory is ahead of Postgres. Changes are queued on the engine thread and written in batches every 100 ms, or earlier when 500 records wait ([writer.ts](../apps/backend/src/engine/persist/writer.ts)). Two rules make this safe:

- **A batch takes every pending bot and critical record.** Otherwise a bot's cash could be committed before the trade that changed it, and a restart would book that trade again ([buffer.ts](../apps/backend/src/engine/persist/buffer.ts)). Only debug logs and equity points may be dropped under load.
- **Writes are idempotent.** Unique indexes on trades, ledger entries and order hashes make a repeated batch harmless ([schema.ts](../apps/backend/src/db/schema.ts)).

A record that Postgres refuses for good goes to a dead-letter file and raises an alert ([deadletter.ts](../apps/backend/src/engine/persist/deadletter.ts)). If the refused record was a pause or a stop, the bot is also listed in a separate file, and the next start does not resume it. The same happens when the engine shuts down while Postgres does not answer.

What an unclean stop leaves behind is repaired at start, in this order ([kernel.ts](../apps/backend/src/engine/kernel.ts), [trading.ts](../apps/backend/src/engine/trading.ts)):

1. Take the engine lock and open the live accounts. This starts their heartbeats, which matters because the venue cancels all orders of an API key about 10 seconds after its last heartbeat ([heartbeat-chain.ts](../apps/backend/src/engine/accounts/heartbeat-chain.ts)).
2. Load bots, open orders, positions and recent fills from Postgres.
3. Read the order journal. It fills in hashes that did not reach Postgres. A signed order without any row is an _orphan_ and is looked up at the venue.
4. Reconcile every live account with the venue. If that fails, its running bots go to `error` and do not trade.
5. Resume the live bots, then reconcile and resume the paper bots in the background.
6. Accept commands.

## One writer, idempotent commands

Only one engine may trade. It holds a Redis lock with a 10-second lease ([engine-lock.ts](../apps/backend/src/bus/engine-lock.ts)) and stops itself when the lock is lost.

The api never changes trading state in the database. It sends a command through a Redis stream and waits for the reply ([command-client.ts](../apps/backend/src/bus/command-client.ts), [command-consumer.ts](../apps/backend/src/bus/command-consumer.ts)). The command id is the client's `Idempotency-Key`. A repeated command joins the one in flight, or gets the stored answer from Redis or from the `command_log` table. The same key with a different payload is a conflict. A command that was interrupted by a crash is never run again: its answer says that the outcome must be checked (DEC-009, DEC-032).

Commands differ in what comes first, memory or disk ([commands.ts](../apps/backend/src/engine/bots/commands.ts)):

| Kind            | Examples                 | Order                                                          |
| --------------- | ------------------------ | -------------------------------------------------------------- |
| Risk-reducing   | pause, stop, cancel      | Applied in memory at once, then waits up to 2 s for the commit |
| Risk-increasing | start, resume, settings  | Committed first, then applied. A refused write applies nothing |
| Money           | create, top up, withdraw | Checked and applied in one step; a refused write reverts it    |

If the commit does not arrive in time, the reply says `persisted: false`.

Before a command runs, the consumer looks up whether this command was already executed. For the risk-reducing ones and the kill switch this lookup may take at most 250 ms. After that they run without it: a second pause does no harm, a missing one does.

## Reconciliation

[reconciler.ts](../apps/backend/src/engine/bots/reconciler.ts) compares the engine with the venue at start, after every reconnect of the user WebSocket and every 60 seconds:

- Local orders that the venue does not list are looked up by hash and receive their final state.
- Trades are read again from 10 minutes before the last stored fill. Known fills are recognised, so only missing ones are booked.
- An open order of our API key that the engine does not know is reported, never cancelled.
- If the bots hold more shares than the account in two consecutive runs, the operator is told. Nothing is corrected automatically.

## Risk controls

The gate checks, in this order, and the first failure wins: bot status, halt flag, trading schedule (buys only), account state, database backlog (buys only), market state, stale market data, price and size rules, and the maximum order size. A sell then needs enough free shares. A buy is also checked against the number of open positions, the exposure per market, the bot's cash and the account's cash. A sell that closes a position skips most limits, so limits cannot trap a position.

A **stop-loss** per bot (optional) compares total PnL with a limit in USD or percent and then closes the positions ([stop-loss.ts](../apps/backend/src/engine/accounting/stop-loss.ts)).

The **kill switch** ([system.ts](../apps/backend/src/engine/bots/system.ts)) pauses all running bots and cancels their orders in one step. As an option it also sells the open positions. It is an action, not a permanent block: until it is dismissed, starting a bot needs an extra confirmation. A bot is halted also when its account cannot trade at that moment; the summary names the bots whose orders or positions may still be open.

The **venue's dead-man switch** covers the case where the engine itself disappears.

At start and then every hour the engine asks Polymarket whether trading is allowed from the server's location ([location-check.ts](../apps/backend/src/engine/location-check.ts)). No live order leaves before the first answer. If the answer is no, live accounts go to `error` and their bots do not trade. When a later check fails, the last answer stays.

## One engine: live, paper, simulation, backtest

| Mode       | Market data               | Execution                                        | Clock   | Purpose                                  |
| ---------- | ------------------------- | ------------------------------------------------ | ------- | ---------------------------------------- |
| Live       | Polymarket                | Polymarket                                       | real    | Trading                                  |
| Paper      | Polymarket                | Paper venue, over loopback HTTP and WebSocket    | real    | Trading without money, next to live      |
| Simulation | Polymarket or a recording | The same matching core as an in-process exchange | real    | Development, end-to-end tests, benchmark |
| Backtest   | Recording                 | The same matching core, called directly          | virtual | Research                                 |

Strategies, risk gate, order router and accounting are the same code in every mode; only the adapters at the edge change. Paper and simulated orders are really signed, sent, journaled and reconciled. A paper order is signed for a different contract address, so its signature is worthless on the real exchange ([domain.ts](../apps/backend/src/venues/paper/domain.ts)).

The matching core ([core.ts](../apps/backend/src/venues/sim/exchange/core.ts), [book-model.ts](../apps/backend/src/venues/sim/exchange/book-model.ts)) fills orders against the real book. It remembers which liquidity a wallet has already taken, estimates the queue ahead of a resting order and applies the venue's taker delay. The paper venue also models network latency ([latency.ts](../apps/backend/src/venues/paper/latency.ts), DEC-047). The backtest ([host.ts](../apps/backend/src/backtest/host.ts)) drives the engine with a virtual clock that jumps from one event to the next (DEC-049). Network latency is a fixed value per run, zero by default.

How to add a strategy is described in [strategies.md](strategies.md).

## Realtime updates in the browser

The browser loads state over HTTP and keeps it current over socket.io ([realtime.service.ts](../apps/backend/src/api/realtime/realtime.service.ts)). Each event carries `{ epoch, n }`: `epoch` changes with every engine start, `n` counts the events of a channel. A subscription is acknowledged with the current `n`. When the client sees a gap or a new epoch, it reloads the affected queries ([socket.ts](../apps/frontend/src/api/socket.ts)). Orders, positions, trades and logs are sent about 20 ms after the change. Metrics and prices are snapshots: they are merged, sent at most four times per second and skipped for a slow connection.

## Security

- **One operator.** The password is stored as an argon2id hash. The session token is random and Redis holds only its SHA-256. The cookie is `HttpOnly` and `SameSite=Strict`, writes need an extra header, and logins are limited per address ([auth](../apps/backend/src/api/auth), [guards.ts](../apps/backend/src/api/http/guards.ts)).
- **Keys at rest** use envelope encryption: a data key per account, wrapped by a master key, each field bound to its account ([envelope.ts](../apps/backend/src/crypto/envelope.ts)). Only the engine has the master key. A private key entered in the browser travels through Redis encrypted with a separate transit key ([transit.ts](../apps/backend/src/crypto/transit.ts)).
- **On-chain calls** are limited to an allowlist: the approvals that trading needs and the redemption of resolved positions. There is no code path that transfers funds out ([relayer.ts](../apps/backend/src/venues/polymarket/relayer.ts)).
- **Network.** Only the reverse proxy publishes ports. Postgres and Redis have no route to the internet ([docker-compose.yml](../deploy/docker-compose.yml)).

## Known limits

- One engine instance and no hot standby. During a restart nobody trades; the venue cancels live orders if it takes too long.
- The engine lock has no fencing token. An engine that stalls for longer than the lease can act for a moment before it notices that another one has taken over.
- A trade that fails to settle after its market was resolved is not undone, because the payout is booked already. The bot's cash and PnL are then wrong by this trade. The operator gets a notification and has to compare the bot with the account.
- A pause is kept through a restart also when Postgres is down, but only if the engine shuts down normally. If it is killed during such an outage, the bot runs again after the next start.
- The journal is written without `fsync`. It survives a crash of the process, not a power loss of the host. After a power loss, reconciliation still finds the orders, but cannot tell which bot placed them.
- If the venue answers the status request of an unknown order with a permanent error four times, the order is marked `rejected`. If it exists after all, reconciliation reports it as an order the engine does not know.
- Only Polymarket deposit wallets are supported (DEC-010).
- Paper fills are an estimate: no market impact, an estimated queue position, no maker rebates.
- A market that resolves without a known winner stays open until the result is available.
- There is no built-in database backup.
- There is one user and no roles.
