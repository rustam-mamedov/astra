# Benchmark

The benchmark measures how much time the engine itself adds between a market event and an order on the wire. It says nothing about the network or the exchange: the exchange is a simulator on the same machine.

## Run it

```sh
pnpm bench:engine --help
pnpm bench:engine            # needs Docker; starts Postgres and Redis in throwaway containers
pnpm bench:engine:dist       # the same with compiled code, as in production
```

A run measures for 30 seconds per mode after a warm-up of 5 seconds. It loads all CPUs, so do not run it next to trading bots. To measure a server, run the command on that server.

## Load

|               |                                                                                                       |
| ------------- | ----------------------------------------------------------------------------------------------------- |
| Market data   | 300 tokens in 150 markets, 1000 WebSocket frames per second                                           |
| Bots          | 20 bots on 4 accounts, together about 50 orders and 50 cancels per second                             |
| Exchange      | Simulator in a child process. It answers after a fixed 40 ms and fills every n-th order               |
| Engine        | The production trading stack, with Postgres writes, Redis snapshots and log files switched on         |
| Order signing | `workers`: in worker threads, as in production. `inline`: on the engine thread, only for a comparison |

The simulator sends its frames on a fixed schedule, even when the engine falls behind.

## What is measured

All times come from the monotonic clock. The segments are defined in [latency.ts](../apps/backend/src/engine/latency.ts), and the running engine exports the same ones as the metric `astra_latency_seconds`.

| Segment                        | From → to                                                                            | Budget p50 / p99, ms |
| ------------------------------ | ------------------------------------------------------------------------------------ | -------------------- |
| WS frame → strategy callbacks  | Market frame received → book updated and all strategy callbacks returned             | 0.2 / 1              |
| Strategy callback              | One callback of one bot                                                              | – / 0.5              |
| `place()` → risk gate          | Strategy places an order → risk gate has accepted it                                 | 0.05 / 0.2           |
| Gate → HTTP bytes              | Accepted → request written. Includes rate limiter, worker hand-off, signing, journal | 1 / 3                |
| HTTP response → strategy event | Response received → order updated and the strategy told                              | 0.2 / 1              |
| User WS trade → accounting     | Trade received → cash, position and P&L booked, stop-loss checked                    | 0.2 / 1              |
| Event loop delay               | Delay of the engine thread                                                           | 1 / 5                |

After the load phase the benchmark checks that bots of one account do not hurt each other. Bot B sends far more orders than the rate limit allows while bot A trades normally. No order of A may be dropped, and A must stay within its budget. Then two flooding bots must each get their share.

With `--paper 20`, twenty paper bots run next to the live ones. `--gate-against` compares this run with an earlier one on the same host and fails when a live p99 is more than 10% worse. With `--restart-trials 5` the benchmark also restarts the engine and measures the time until the bots run again.

## Results

Three runs in a row of `pnpm bench:engine:dist` with default settings, mode `workers`, lowest and highest value of the three. Machine: Apple M4 Pro, 14 cores, 48 GB, macOS 26.6, Node 24.21, Postgres and Redis in Docker, nothing else busy. Date: 25 December 2026.

| Segment                        | p50, ms     | p99, ms     |
| ------------------------------ | ----------- | ----------- |
| WS frame → strategy callbacks  | 0.014–0.016 | 0.071–0.10  |
| Strategy callback              | < 0.001     | 0.031–0.045 |
| `place()` → risk gate          | 0.011–0.015 | 0.026–0.038 |
| Gate → HTTP bytes              | 0.52–0.60   | 0.87–1.57   |
| HTTP response → strategy event | 0.065–0.077 | 0.20–0.50   |
| User WS trade → accounting     | 0.057–0.067 | 0.12–0.19   |
| Event loop delay               | < 0.001     | 0.15–0.18   |

Each run handled 30,000 frames and sent about 1,430 orders. All latency budgets held in all three runs. The check that a flooding bot does not slow down its neighbour passed twice and failed once: in the third run the neighbour's gate → HTTP p99 was 3.85 ms, over the budget of 3 ms, against 1.17 and 1.25 ms before. That phase sends only about 100 orders for the neighbour, so its p99 is close to the single slowest one. No order was dropped in any run. With other programs running on the same machine, the budget for gate → HTTP bytes can fail in the load phase too.

## How to read the numbers

- **They are not order latency.** Add the round trip to the exchange, which is usually much larger. The engine measures it separately as `astra_exchange_rtt_seconds`.
- **The host matters.** The budgets were set for a server with 8 CPUs. On a smaller machine the run reports them but does not fail. The checks for dropped orders and fair shares count everywhere.
- **The load is synthetic.** Message sizes and rates are steady. Real markets have bursts.
- **A p99 from 30 seconds is noisy.** At 50 orders per second it rests on the slowest 15 orders. Compare several runs before you call something a regression.
- **The path to the browser is not included.** A [separate test](../apps/backend/test/e2e/realtime-latency.test.ts) measures engine → Redis → API → socket.

Why orders are signed in worker threads, and why these threads spin for a short time after a request, is explained in [DEC-030](decisions.md#dec-030).

The code is in [apps/backend/bench](../apps/backend/bench): [engine.ts](../apps/backend/bench/engine.ts) runs the phases, [venue.ts](../apps/backend/bench/venue.ts) is the exchange side, [gate.ts](../apps/backend/bench/gate.ts) compares two runs. The percentiles of an older run in [baseline.json](../apps/backend/bench/baseline.json) are only used to print a warning when a p99 is more than 20% higher.
