# Decision log

Why the system works the way it does. Code comments refer to these entries as `DEC-NNN`. Numbers are permanent. Some are missing because the entry was purely operational.

[architecture.md](architecture.md) describes the system as a whole.

## Start here

These entries explain the parts that are hardest to get right in a trading system:

1. [What to do when the outcome of an order is unknown](#dec-025) (DEC-025)
2. [Workers, an order journal, and signing before sending](#dec-023) (DEC-023)
3. [Threads that do not go to sleep](#dec-030) (DEC-030)
4. [How paper trading decides that an order fills](#dec-047) (DEC-047)
5. [A command runs at most once](#dec-009) (DEC-009, DEC-032)
6. [Matching the venue's rounding to the last micro-dollar](#dec-036) (DEC-036, DEC-060)
7. [Reconciliation reports, it does not guess](#dec-035) (DEC-035)
8. [Backtests run the production engine](#dec-049) (DEC-049)

## Repository

<a id="dec-002"></a>

### DEC-002 Scan exactly what git could commit

**Decision.** The local secret scan covers tracked files and untracked files that are not ignored. CI scans the whole history. There is no allowlist.

**Why.** Scanning the working directory reports secrets in ignored files that will never be committed. An allowlist hides a real leak as easily as a false alarm. See [secret-scan.sh](../scripts/secret-scan.sh).

<a id="dec-003"></a>

### DEC-003 Extra secret rules, and test data that does not trigger them

**Decision.** [.gitleaks.toml](../.gitleaks.toml) extends the default rules with a cloud provider token format that they miss. Test fixtures that look like secrets are changed instead of being excluded: a fake key is built at run time, a misleading field name is renamed.

## Commands

<a id="dec-009"></a>

### DEC-009 A command runs at most once

**Context.** The api sends commands to the engine through a Redis stream. A browser may retry, the api may time out, and the engine may restart between the effect and the reply.

**Decision.** The command id is the client's `Idempotency-Key`. The engine registers the id in memory before its first `await`, so two copies of a command cannot both start. The reply is kept in Redis for 10 minutes, together with a keyed fingerprint of the command type and payload.

- Same id, same payload: the caller gets the original reply.
- Same id, different payload: `IDEMPOTENCY_CONFLICT`.
- An internal error is a final reply, because part of the effect may have happened.
- A business rejection, such as "not enough cash", is not stored. It has no effect, and a later retry may succeed.

The fingerprint is an HMAC and not a plain hash, because some payloads contain secrets.

**Consequence.** A handler may throw a business rejection only before its first effect. Code: [command-consumer.ts](../apps/backend/src/bus/command-consumer.ts), [fingerprint.ts](../apps/backend/src/bus/fingerprint.ts).

<a id="dec-032"></a>

### DEC-032 `command_log` is the durable memory of commands

**Context.** Redis forgets a reply after 10 minutes, or earlier if it loses data. Creating a bot twice is not acceptable.

**Decision.** The engine writes a start row before it runs a command and the outcome after it. The outcome is committed in the same group as the effects of the command. A repeated command is looked up in memory, then in Redis, then in Postgres.

A start row without an outcome means that the engine died in the middle. The command is **not** run again. The caller is told that the engine restarted and that the result must be checked.

**Rejected.** Running the command again and relying on every handler being repeatable. One handler that is not would move money twice. Code: [command-journal.ts](../apps/backend/src/engine/command-journal.ts).

<a id="dec-028"></a>

### DEC-028 A failed start does not undo a creation

"Create and start" is one command with two effects. If the start is refused, the bot still exists, the reply contains its id, and the reason is in the bot's log. If the reply were an error, the user would try again and create a second bot. Code: [commands.ts](../apps/backend/src/engine/bots/commands.ts).

## Orders and execution

<a id="dec-010"></a>

### DEC-010 A small Polymarket client of our own

**Context.** The official SDK hides details that matter here: the order hash, the exact bytes sent, and which errors mean "refused" and which mean "unknown".

**Decision.** The client is written in this repository and checked against the official SDK with recorded test vectors. The SDK is a reference, not a dependency.

- The order id is the EIP-712 hash of the order. It is known before the request is sent.
- Amounts are converted with integer arithmetic and must equal the SDK's result for every vector.
- A 4xx answer (408 excepted), or a 503 that says trading is off, is a refusal: the order does not exist. A broken connection, a 408 or another 5xx is an unknown outcome.
- A fill-or-kill order that finds no liquidity comes back as HTTP 400. This is a normal result, not an error.
- Good-till-date orders expire one minute before the time that is sent. The client adds that minute.

**Limits.** Only deposit wallets (signature type 3) are supported. Code: [order-signing.ts](../apps/backend/src/venues/polymarket/order-signing.ts), [amounts.ts](../apps/backend/src/venues/polymarket/amounts.ts), [clob.ts](../apps/backend/src/venues/polymarket/clob.ts).

<a id="dec-013"></a>

### DEC-013 Several small venue interfaces instead of one adapter

**Context.** The first design had one `VenueAdapter` with every method of an exchange.

**Decision.** Each consumer has its own narrow interface: account sync, order submission, market data, reference prices, user events. The simulator replaces the parts below these interfaces.

**Why.** The parts live on different threads and have different failure behaviour. One object would have to be proxied across threads, and its tests would need a fake of the whole exchange. Results of a batch are matched by order id, never by position in the answer. Code: [ports.ts](../apps/backend/src/engine/ports.ts), [hub.ts](../apps/backend/src/engine/marketdata/hub.ts).

<a id="dec-018"></a>

### DEC-018 Synchronous risk gate with reserves

**Decision.** The gate runs on the engine thread inside `place()`, does no I/O and returns the first failure. An accepted order reserves its worst-case cost at once. The reserve is a pure function of the order's state, so it can be recalculated after a restart and cannot drift.

**Rejected.** Checking the venue balance before each order. It costs a round trip, and the answer is already old when it arrives. Code: [gate.ts](../apps/backend/src/engine/risk/gate.ts), [reserves.ts](../apps/backend/src/engine/risk/reserves.ts).

<a id="dec-019"></a>

### DEC-019 Fair rate limiting inside one account

**Context.** The venue limits requests per account. Several bots share one account.

**Decision.** One token bucket per account, with start-time fair queueing between bots. Cancels and closing sells use a priority lane. A waiting order has a deadline of 500 ms, because an old order is worse than none.

**Consequence.** A bot that places too many orders delays itself, not its neighbours. The remaining-requests header of the venue can lower the local estimate, never raise it. Code: [rate-limiter.ts](../apps/backend/src/engine/execution/rate-limiter.ts).

<a id="dec-023"></a>

### DEC-023 Execution workers and the order journal

**Context.** Signing takes a noticeable part of a millisecond of CPU time. If the process dies after sending an order and before saving it, the order exists only at the venue.

**Decision.** Worker threads sign and send. Before the first byte leaves, the worker appends the signed request to a local file with one synchronous write per batch. At the next start the engine compares the files with the `orders` table and asks the venue about every order it does not know.

- If the journal cannot be written, the order is not sent.
- A journal file is deleted only when every hash in it has a row in Postgres.
- An incomplete last line is ignored: its order was never sent.

**Rejected.**

- _Commit to Postgres before sending._ Safer against power loss, but it adds a database round trip to every order.
- _`fsync` for every write._ It would cost milliseconds. The journal protects against a crash of the process. Loss of the whole host is left to reconciliation.

Code: [journal.ts](../apps/backend/src/engine/execution/journal.ts), [executor.ts](../apps/backend/src/engine/execution/executor.ts).

<a id="dec-025"></a>

### DEC-025 What to do when the outcome of an order is unknown

**Context.** A request was written to the socket and the connection broke. The order may be resting, may be filled, or may never have arrived. Treating it as failed risks a double position. Treating it as live blocks the bot's cash.

**Decision.** `unknown` is a real order state with its own procedure:

1. The reserve stays. The strategy sees the state.
2. If the decision is less than one second old and the bot may still trade, the **same signed bytes** are sent once more. The hash is the same, so the venue cannot create a second order. Each of the two attempts also repeats the request once if the venue answers `order timed out`.
3. The order is polled by its hash after 0.5, 1, 2, 4 and 8 seconds, until 30 seconds have passed.
4. At the end it is cancelled by id and read once more. If the venue does not know it, it is marked `rejected` and the reserve is released.
5. If the venue cannot be reached, nothing is known. The order stays `unknown`, keeps its reserve, and the check is repeated. A refused resend proves nothing either, because the first copy may have arrived.

An order that was reported as not sent cannot exist at the venue and is rejected at once. If the worker died and its journal cannot be read, nothing says whether the order was sent, and its id is lost too. It becomes `unknown` and is looked for among the open orders and trades of the account. If a complete search after the 30 seconds finds nothing that fits, it is marked `rejected` with an error in the bot's log.

A trade that arrives on the user channel at any point proves that the order was accepted.

**Rejected.** "Cancel all" after a network error. It would also cancel the healthy orders of every other bot on the account.

**Related rules.** Cash moves only when a trade is booked, never on an HTTP answer. A trade is booked once per trade id and order. If the settlement fails, the stored deltas are reversed, not recalculated. A position whose market is resolved is the exception: it stays as it is and the operator is told. Code: [orders.ts](../apps/backend/src/engine/bots/orders.ts).

<a id="dec-030"></a>

### DEC-030 Threads that do not go to sleep

**Context.** Under a realistic load the CPU is mostly idle, and that was the problem. An idle core lowers its clock and the thread has to be woken up. In measurements on an 8-core server, the same signature took about 2.7 times longer after a pause of 20 ms (median 0.46 ms against 1.26 ms).

**Decision.** After a live request, the worker and the engine thread keep their event loops turning for `EXECUTION_SPIN_MS`, two seconds by default on hosts with at least 8 cores. Requests are routed to the worker that was used last, as long as it has no more unsigned work than the others, so one warm worker does most of the work.

**Result.** The slowest 1% of "answer received to strategy informed" fell from 1.3–2.4 ms to 0.34–0.6 ms in the same benchmark.

**Cost.** Up to two busy cores while orders flow. The first order after a quiet period still takes the slow path. On smaller hosts the feature is off. The young generation of the garbage collector was also enlarged, because short-lived market data objects filled it too quickly. Code: [hot-loop.ts](../apps/backend/src/engine/execution/hot-loop.ts), [pool.ts](../apps/backend/src/engine/execution/pool.ts). How it is measured: [benchmarks.md](benchmarks.md).

<a id="dec-033"></a>

### DEC-033 Restart workers, but not forever

A dead worker is replaced with a growing delay. Orders that it had written to the journal become `unknown`, all others are reported as not sent. If the journal cannot be read, all orders in flight become `unknown`. After five quick deaths in a row the engine reports itself unhealthy. Shutdown has a deadline for each step, so a stuck step cannot keep the engine lock.

<a id="dec-035"></a>

### DEC-035 Reconciliation reports, it does not guess

**Context.** The engine and the venue can disagree after a crash, a lost WebSocket message, or because the owner trades by hand in the same wallet.

**Decision.** Facts are repaired, interpretations are not.

- A trade that the engine missed is booked. An order that has ended gets its final state.
- An order that was signed with our key but is unknown to the engine is reported as an error and left alone.
- If bots hold more shares than the wallet in two runs in a row, the operator is warned. One run is not enough, because settlement takes seconds. The books are not changed.

**Rejected.** Setting local positions to the venue's numbers. A wallet can hold shares that belong to no bot, so an automatic correction would assign manual trades to a random bot and hide the actual error.

**Consequence.** A live account that cannot be reconciled at start does not trade. Code: [reconciler.ts](../apps/backend/src/engine/bots/reconciler.ts).

<a id="dec-038"></a>

### DEC-038 The minimum order size applies only to resting orders

The market's minimum size limits orders that rest in the book. A market buy needs at least 1 USD, a market sell at least 0.01 share. Without this distinction a bot could not close a small rest of a position. Code: [normalize.ts](../apps/backend/src/engine/risk/normalize.ts).

## Accounting

<a id="dec-017"></a>

### DEC-017 Exact integers and one equation

**Decision.** Money is `bigint` in millionths. For every bot, `cash + cost basis of open positions + pending redemption = capital + realized PnL`. The equation is checked with `===` at run time. There is no tolerance, because a tolerance would hide small systematic errors.

**How.** Average cost. A partial sale removes a rounded part of the cost and the last sale removes the rest, so nothing is lost. A booked fill stores its deltas, and a reversal subtracts exactly those. Code: [book.ts](../apps/backend/src/engine/accounting/book.ts), [accounting.property.test.ts](../apps/backend/src/engine/accounting/accounting.property.test.ts).

<a id="dec-027"></a>

### DEC-027 Balance of the venue minus what is still settling

**Context.** A trade is matched off chain and settled on chain seconds later. In between, the balance reported by the venue does not contain it.

**Decision.** The engine compares its books with `venue cash − unsettled buys + unsettled sells`. The value is computed where it is used and follows the state of each trade. Without it, each fill would look like missing money for a few seconds. A confirmed trade keeps its correction until a balance reading that started after the confirmation: the last reading does not contain the trade yet, and dropping the correction earlier would let the same money be spent twice. A trade that is settled on chain but not confirmed is still corrected, so for a moment the value can be off by that trade. Code: [core.ts](../apps/backend/src/engine/bots/core.ts).

<a id="dec-036"></a>

### DEC-036 Matching the venue's rounding to the last micro-dollar

**Context.** The documentation gives the fee formula but not the rounding. Rounding "to the nearest" looked correct and was wrong by a few millionths per fill, which breaks an equation without tolerance.

**Decision.** The rules were derived by comparing booked amounts with balances of the live venue:

- the taker fee is truncated to 5 decimals;
- a taker buy costs `shares × price`, rounded half to even in millionths;
- the proceeds of a sale are rounded down, the cost of a maker buy is rounded up.

**Remaining difference.** A few maker fills with six decimals in the size differ by one millionth, always in favour of the wallet. Code: [fees.ts](../apps/backend/src/engine/accounting/fees.ts), [fills.ts](../apps/backend/src/engine/accounting/fills.ts).

<a id="dec-060"></a>

### DEC-060 One fee per fill, not per counterparty

**Context.** A taker order can match several makers at different prices. The engine calculated and rounded a fee for each of them. The sum differed from what the venue charged, because the fee depends on the price in a non-linear way and each part was rounded.

**Decision.** The fee is calculated once, at the exact average price of the whole fill, kept as a fraction until the last step.

**How it was found.** The account check compared books and balance without a "small differences are fine" threshold, and reported a mismatch of a fraction of a cent. The simulator uses the same function, so paper and backtest results changed with it. Code: [fills.ts](../apps/backend/src/engine/accounting/fills.ts).

<a id="dec-039"></a>

### DEC-039 Equity curves are thinned out, ledger points are not

Equity is stored every 5 seconds, then reduced to one point per minute and later to one per 15 minutes. Points that belong to a deposit or a withdrawal are always kept, because period PnL and drawdown are wrong without them. Code: [downsample.ts](../apps/backend/src/db/downsample.ts).

<a id="dec-059"></a>

### DEC-059 The stop-loss can be turned off, but only explicitly

A stop-loss was mandatory at first. Some strategies hold positions to resolution, where a temporary mark-price loss means little. The limit may now be `null`, but the field must be present: a client that forgets it gets an error, not a bot without protection. Code: [stop-loss.ts](../apps/backend/src/engine/accounting/stop-loss.ts).

## Runtime and persistence

<a id="dec-016"></a>

### DEC-016 One engine thread, the same path for simulation

**Decision.** Books, strategies, risk and accounting share one thread. Signing, HTTP and database writes are on other threads. All timers of the engine run on one scheduler, which is also what makes virtual time possible ([DEC-049](#dec-049)).

The simulated exchange is a real local HTTP and WebSocket server that behaves like the subset of the CLOB API the engine uses. The engine connects to it with its normal client, so a simulation run covers signing, journal, rate limiter, connection handling and reconciliation.

**Rejected.** A mock behind an `if (simulation)`. It would leave the riskiest code untested. Code: [clock.ts](../apps/backend/src/engine/core/clock.ts), [server.ts](../apps/backend/src/venues/sim/exchange/server.ts).

<a id="dec-020"></a>

### DEC-020 Batches that never split cause and effect

**Context.** Fills update a bot row many times per second, so writes are merged and sent in batches. If a batch contained the bot's new cash without the trade that caused it, a crash at that moment would book the trade twice after the restart.

**Decision.** A batch always takes all pending bot and critical records. Only debug logs and equity points have a limit and may be dropped. If one record is refused by Postgres, the batch is divided with savepoints until the bad record is found, and that record goes to a dead-letter file. Connection errors are retried without end. Code: [buffer.ts](../apps/backend/src/engine/persist/buffer.ts), [apply.ts](../apps/backend/src/engine/persist/apply.ts).

<a id="dec-021"></a>

### DEC-021 Shared market data, and "stale" as a state

One subscription per token is shared by all bots and is kept for a short time after the last one leaves. A book is stale from the moment of subscription or disconnect until a full snapshot arrives. A stale book blocks new orders for its market. Code: [hub.ts](../apps/backend/src/engine/marketdata/hub.ts).

<a id="dec-024"></a>

### DEC-024 One bot cannot take down another

**Decision.** Each callback runs in its own `try/catch` with a time budget of 0.5 ms. An exception or 100 slow callbacks in a row stop that bot only. Events that a callback causes are queued and not delivered inside it. A chain of more than 1,000 events is treated as an endless loop. A bot subscribes to a price feed when it reads it for the first time. Every start creates a new strategy object, and events for an old one are dropped.

**Limit.** An endless loop inside one callback cannot be interrupted, because strategies share the thread. Isolating every bot in its own thread would remove this risk, but would add a thread hop to each market update. Code: [runtime.ts](../apps/backend/src/engine/bots/runtime.ts).

<a id="dec-034"></a>

### DEC-034 Redemption is a transaction that must not be repeated blindly

**Context.** After a market resolves, winning shares are redeemed on chain through a relayer. A lost answer does not say whether the transaction exists.

**Decision.** Losing positions are final at once. For winning ones a `redemptions` row is committed **before** the transaction is sent. After a restart, a row with a transaction id waits for that transaction. A row without one checks the token balance first: a balance of zero means that the earlier attempt succeeded. An account sends at most one redemption per minute. After five attempts the operator is told, and the engine tries again at a slower pace.

The same module moves a bot to the next market of a series. It subscribes to the next book two minutes in advance, so the bot does not start with an empty one. Code: [lifecycle.ts](../apps/backend/src/engine/bots/lifecycle.ts).

<a id="dec-042"></a>

### DEC-042 Repair scripts take the engine's lock

Replaying the dead-letter file and retrying redemptions change money, so both scripts require a stopped engine and hold the same lock. They only print their plan unless they are told to apply it, and each record is its own transaction. Records that newer state has replaced are skipped by default. Code: [replay-deadletter.ts](../apps/backend/src/scripts/replay-deadletter.ts), [retry-redeem.ts](../apps/backend/src/scripts/retry-redeem.ts).

<a id="dec-043"></a>

### DEC-043 20 ms to the browser

**Decision.** Changes of orders, positions, trades and logs are collected for 20 ms from the first change and then published. Metrics are snapshots with their own, slower rate. Collecting is needed because one market frame can change many rows.

**Why not faster.** A screen refreshes every 16 ms. The engine thread has better use for the time. Code: [publisher.ts](../apps/backend/src/engine/bots/publisher.ts), [realtime-latency.test.ts](../apps/backend/test/e2e/realtime-latency.test.ts).

## Accounts and keys

<a id="dec-015"></a>

### DEC-015 Account secrets and connection

**Decision.** Every account has its own data key, and the master key encrypts only data keys. Each ciphertext is bound to its account and field, so values cannot be swapped between rows. Rotating the master key encrypts the data keys again and does not touch the secrets.

The result of "test connection" is kept encrypted in Redis for 10 minutes and can be used once. The user does not enter the private key a second time, and the browser never gets it back.

An account whose API key is refused gets one attempt to derive a new key. Then it goes to `error`. Code: [envelope.ts](../apps/backend/src/crypto/envelope.ts), [verification-store.ts](../apps/backend/src/engine/accounts/verification-store.ts), [account-service.ts](../apps/backend/src/engine/accounts/account-service.ts).

## Knowledge about the venue

<a id="dec-011"></a>

### DEC-011 Probes with a safety harness

**Context.** Some behaviour of the exchange can only be found out by trading.

**Decision.** Each open question has a small program in [probes](../apps/backend/src/probes). All of them share one harness ([guard.ts](../apps/backend/src/probes/guard.ts)): it refuses to run when the location is blocked, when the account can only close positions, when there are foreign open orders, or when the worst-case cost is above a fixed budget of 5 USD that can only be lowered. A probe cancels its own orders when it ends, also after an error.

<a id="dec-012"></a>

### DEC-012 The API as it is, not as it is documented

Differences between documentation and behaviour are collected in [polymarket-notes.md](polymarket-notes.md). Each one has a parser test with a recorded message. Example: the hash in book messages cannot be reproduced, so the engine compares the best prices instead to notice a wrong book.

<a id="dec-014"></a>

### DEC-014 Measured facts behind the execution path

What the probes showed and what follows from it:

- HTTP/2 was faster than HTTP/1.1 for order submission, most of all in the slowest 1%. It is the default.
- The venue rejects an order that would trade against another order of the same API key. The engine therefore does not model such trades. Two keys of one wallet were not tested.
- The heartbeat is a dead-man switch per API key, not per connection. One missing beat cancels all orders of the key.
- A subscription message above about 64 KB is ignored without an error. The engine subscribes in batches of 100 tokens.
- A signed order stays valid for an hour, which allows a strategy to prepare it in advance.
- Fill prices can have more than 6 decimals. The raw text is kept, and amounts are calculated from it.

Details and conditions: [polymarket-notes.md](polymarket-notes.md).

<a id="dec-037"></a>

### DEC-037 Messages that arrive in the wrong order

**Context.** The venue sends the new best price before the update that explains it. All updates of one match already carry the final best price. A trade can arrive on the user channel before the answer to the order.

**Decision.** A book is called inconsistent only if a difference lasts longer than one second. A trade with an unknown order hash waits 10 seconds for its order before it is treated as a manual trade. A market maker must ignore its own quotes when it reads the mid price, or it follows itself. Code: [market-ws.ts](../apps/backend/src/venues/polymarket/market-ws.ts), [orders.ts](../apps/backend/src/engine/bots/orders.ts).

## Simulation, paper trading, backtest

<a id="dec-026"></a>

### DEC-026 Recorded market data in the venue's own format

A recording is a text file with one message per line: time, source and the original message. The replay server sends these messages over a local WebSocket, so the normal parsers read them. The fill rules of the first version were replaced by [DEC-047](#dec-047). Code: [replay](../apps/backend/src/venues/sim/replay).

<a id="dec-029"></a>

### DEC-029 The test recording is generated and reproducible

The recording for tests is written by [gen-sim-fixture.ts](../apps/backend/src/scripts/gen-sim-fixture.ts) from a fixed seed, byte for byte the same each time. It uses the market ids of the example strategies, so they can be selected in simulation without a connection to the internet.

<a id="dec-047"></a>

### DEC-047 How paper trading decides that an order fills

**Context.** A simple paper mode fills an order as soon as the market touches its price. This is far too optimistic: it ignores the queue, and it lets the same 100 displayed shares fill ten orders.

**Decision.** Paper accounts trade against the real order book on a local venue with its own fill model. Every fill comes from exactly one of three sources:

1. **Taking.** The order walks the visible levels. What it takes is remembered as a _claim_ of this wallet, and only `visible size − claim` is available next time. A repeated snapshot does not refill the level, only new size does. YES at price `p` and NO at `1 − p` are the same liquidity, so a claim counts on both sides.
2. **Crossing.** The market moves through the price of a resting order. The order fills at its own price.
3. **Prints.** A real trade happens at the price of a resting order. The order fills only with the part of the trade that is left after everybody ahead of it in the queue.

The queue ahead is the size that was visible when the order arrived. It shrinks with real trades. When size disappears without a trade, it was cancelled, and the queue shrinks in proportion. Trades and book updates come on separate messages, so they are paired within a one-second window.

**The rest of the venue is modelled as well.** Orders arrive after a network delay taken from the live latency histogram. The venue's taker delay is applied. Bought shares can be sold only after settlement ([DEC-053](#dec-053)). The venue cancels resting orders when the heartbeat stops. Money goes through the same function as live fills.

**Isolation.** The venue runs in its own thread and answers over loopback HTTP and WebSocket. An answer is sent only after its Postgres commit, so the engine never learns something that a crash could undo. Paper accounts have their own execution worker, and paper work on the engine thread gives way to live work every 20 µs. Orders are signed for a contract address that does not exist on the real exchange.

**Rollback floor.** An old release that does not know about paper accounts would treat them as live ones. Images therefore carry a schema number, and the deploy script refuses a rollback below it while paper data exists ([deploy.sh](../deploy/deploy.sh)).

**Limits.** No market impact. Two paper wallets do not see each other. The queue position is an estimate. Maker rebates are not paid. Nothing fills while the engine is off. Paper load can still slow down live bots a little, which was measured and accepted. Code: [core.ts](../apps/backend/src/venues/sim/exchange/core.ts), [book-model.ts](../apps/backend/src/venues/sim/exchange/book-model.ts), [venues/paper](../apps/backend/src/venues/paper).

<a id="dec-049"></a>

### DEC-049 Backtests run the production engine

**Context.** A separate backtester is a second implementation of the strategy, the fees and the risk rules. When live results differ from the test, nobody knows whether the market or the code is the reason.

**Decision.** The backtest builds the normal engine with the normal strategies and puts it on a virtual clock. The clock jumps to the next record, the next timer or the next full second. Orders are really signed and matched by the fill model of [DEC-047](#dec-047). There is no backtest version of a strategy.

- **No look-ahead.** A record carries the time at which a collector received it. The exchange sees a message before the engine does. Market metadata is shown as it was at the virtual time.
- **Parameter search with a holdout.** The best parameter sets of the training period are tested on later days that the search has not seen. Each run has its own process.
- **Speed.** Book changes are merged to one frame per token in 100 ms. The last state in the interval is used at its own time.

**Approximations.** Order requests take a fixed time (`--latency-ms`, zero by default, which is optimistic) plus the venue's taker delay. Only the top 5 levels are loaded by default. The bot's orders do not move the recorded market. The 60-second average reference price is calculated from ticks and can differ from the official one; the `fetch` command reports how often. Code: [host.ts](../apps/backend/src/backtest/host.ts), [cli.ts](../apps/backend/src/backtest/cli.ts).

<a id="dec-053"></a>

### DEC-053 Bought shares cannot be sold at once

On the real venue a sell right after a buy is rejected until the buy has settled on chain, a few seconds later. The simulator allowed it, so strategies looked better on paper. Now shares become sellable 3 seconds after the match by default. Code: [core.ts](../apps/backend/src/venues/sim/exchange/core.ts).

## Strategies and bots

<a id="dec-022"></a>

### DEC-022 Parameters are data, and versions do not change

**Decision.** A strategy describes its parameters in a schema. The dashboard builds the form from it, and the engine validates against the same schema. A bot is tied to one strategy version. A released version is never edited, a change is a new directory. A test fails when a version that a bot uses is no longer in the build.

**Why.** An edit would change the behaviour of a bot that is already running with money. See [strategies.md](strategies.md), [params.ts](../apps/backend/src/engine/strategy-sdk/params.ts), [pinned-versions.json](../apps/backend/src/strategies/pinned-versions.json).

<a id="dec-040"></a>

### DEC-040 Market making on short series

In a market that lives five minutes, the price runs to 0 or 1 at the end, and resting quotes only collect losses. The market maker removes its quotes 60 seconds before the end and moves to the next market of the series. An order that was just cancelled counts as its own for 3 more seconds, because the public book still shows it. An empty side of the book is read as 0 or 1. Code: [spread-market-maker](../apps/backend/src/strategies/spread-market-maker/1.0.0/index.ts).

<a id="dec-050"></a>

### DEC-050 Momentum 1.1.0: a direction parameter

The strategy could only follow a price move. Version 1.1.0 adds `direction`, so the opposite hypothesis can be tested with the same code. Version 1.0.0 stays available for bots that use it. Code: [1.1.0](../apps/backend/src/strategies/crypto-updown-momentum/1.1.0/index.ts).

<a id="dec-052"></a>

### DEC-052 Momentum 1.1.1: do not repeat a hopeless order

A take-profit order below the minimum size was rejected by the risk gate and placed again on each tick. A rejection that depends only on the order itself will not change, so version 1.1.1 does not repeat it. Temporary rejections are still retried. Code: [1.1.1](../apps/backend/src/strategies/crypto-updown-momentum/1.1.1/index.ts).

<a id="dec-054"></a>

### DEC-054 Momentum 1.2.0: complete a partial entry

A market order often fills only in part. Earlier versions kept the small position, which was sometimes too small to be sold with a resting order. Version 1.2.0 buys the missing part while the entry conditions still hold. If the added shares are too few for a take-profit order of their own, the resting one is cancelled and replaced by one for the whole position. Code: [1.2.0](../apps/backend/src/strategies/crypto-updown-momentum/1.2.0/index.ts).

<a id="dec-055"></a>

### DEC-055 Trading schedule in local time

**Decision.** A bot can have time windows in which it may or may not buy, with a named time zone, so daylight saving time is handled. The check is part of the risk gate and not of the strategy, so it works for each strategy. It blocks only buys: an exit must be possible at any time. A schedule that cannot be read blocks buys. Resting buy orders are cancelled when a window closes. Code: [schedule.ts](../packages/shared/src/schedule.ts), [gate.ts](../apps/backend/src/engine/risk/gate.ts).

<a id="dec-056"></a>

### DEC-056 Bot groups are only a view

Groups are folders in the dashboard, and a bot is in at most one. The api owns them. The engine does not know them, so risk limits, the kill switch and notifications never depend on a folder. Warnings that need attention are shown for all bots, also when one group is selected.

Membership is a separate list and not a field of the bot. The engine publishes whole bot objects, and each update would erase a field that the engine does not know. The migration only adds tables, so an older release still works. Code: [groups.controller.ts](../apps/backend/src/api/routes/groups.controller.ts).

## Dashboard

<a id="dec-057"></a>

### DEC-057 Tables remember their sorting

The sort order of a table is a personal preference and is kept in the browser's local storage, not in the URL. Old links with a sort in the URL still work once. Code: [table-sorting.ts](../apps/frontend/src/components/table-sorting.ts).

<a id="dec-058"></a>

### DEC-058 Columns can be moved, also with the keyboard

Columns are dragged by their header, or moved with Alt and the arrow keys. The order is stored by column id. New columns of a later version appear at their default place, and removed ones are ignored. Code: [column-order.ts](../apps/frontend/src/components/column-order.ts), [column-drag.ts](../apps/frontend/src/components/column-drag.ts).
