# Polymarket probes

The exchange documentation leaves questions open that matter for real money: is the minimum order size in shares or in dollars, does a missed heartbeat cancel the orders of one API key or of the whole wallet, how old may a signed order be. The probes answer them with small experiments against the real exchange. Every probe asks one question, has a hard limit of $5 at risk, cleans up after itself and writes its evidence to a JSON file.

You do not need them to run Astra. Run them when the exchange changes its API, or before you rely on behaviour that is not documented.

The code is in `apps/backend/src/probes/` and is part of the backend image (`dist/probes/run.js`). This directory holds the launcher `run.sh` and this guide.

## The probes

A probe is named by its number, which is also the prefix of its file. `mos` is the market's minimum order size.

| Probe       | File                    | Question                                                                                                                                      | Orders                                                                                                                         | Most it can lose                        |
| ----------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| `latency`   | `latency.ts`            | How far is the exchange from this machine? TCP, TLS, `GET /time` (cold and keep-alive, 200 samples), WebSocket open and first message         | none                                                                                                                           | nothing                                 |
| `P1`        | `p1-self-trade.ts`      | What happens when an order would trade with our own resting order: executed, rejected, or the resting order cancelled?                        | a resting BUY and a crossing SELL at the same price, a far BUY as a control; buys `mos` shares first unless P5 or P6 left some | `mos` × ask + fee, plus the resting BUY |
| `P2`        | `p2-heartbeat-scope.ts` | Does a missed heartbeat cancel the orders of one API key or of the whole wallet? Does the switch stay armed?                                  | up to three far BUYs with two API keys                                                                                         | about 3 × `mos` × lowest tick           |
| `P3`        | `p3-transport.ts`       | HTTP/1.1 keep-alive or HTTP/2 for `POST /order` and `DELETE /orders`?                                                                         | 20 far BUYs per protocol, one at a time, cancelled at once                                                                     | `mos` × lowest tick                     |
| `P4`        | `p4-min-size.ts`        | Is the minimum order size in shares or in dollars?                                                                                            | four BUYs far below the market, cancelled at once                                                                              | `mos` × $0.05                           |
| `P5`        | `p5-order-hash.ts`      | Is the locally computed EIP-712 hash the exchange's `orderID`? How old may a signed `timestamp` be? Is a rounded-down `takerAmount` accepted? | far BUYs, cancelled at once, and one $1 market BUY                                                                             | $1 + fee (the shares are kept)          |
| `P6`        | `p6-fees-fills.ts`      | Is the taker fee what the formula says? What does a trade record contain?                                                                     | one market BUY                                                                                                                 | $2 + fee (the shares are kept)          |
| `P7`        | `p7-relayer-auth.ts`    | Can a Relayer API key be checked without submitting a transaction?                                                                            | none                                                                                                                           | nothing                                 |
| `P8`        | `p8-ws-limits.ts`       | How many assets fit into one market WebSocket message and one connection?                                                                     | none                                                                                                                           | nothing                                 |
| `P9`        | `p9-marketable-min.ts`  | Does the minimum size also apply to orders that execute at once?                                                                              | one $1 FAK BUY, then a FAK SELL of those shares                                                                                | $1 + fee                                |
| `smoke`     | `smoke-live.ts`         | Does the whole order path work, and does Astra's accounting match the exchange to the last micro-dollar? See below                            | a far BUY, a FAK BUY, a FAK SELL                                                                                               | $3 + fees                               |
| `reconcile` | `reconcile.ts`          | Is the account clean after live trading? Open orders of both API keys, exchange cash against the chain, positions                             | none                                                                                                                           | nothing                                 |

`all` runs `latency, P7, P8, P4, P5, P3, P6, P1, P2`. Read-only probes come first, P1 reuses the shares bought by P5 and P6, and P2 runs last because it plays with the dead-man switch. `P9`, `smoke` and `reconcile` run only by name.

### What they found (September 2026)

- **P1:** an order that would cross our own resting order of the same API key is rejected as a whole (`order <hash> crosses the book`).
- **P2:** the switch works per API key and fires once; an order placed afterwards without a heartbeat stays open.
- **P3:** HTTP/2 was faster for `POST /order` (median 61 ms against 71 ms, p99 70 ms against 148 ms), so Astra uses it for the CLOB.
- **P4:** the minimum is in shares. A market BUY has a separate minimum of $1.
- **P5:** the hash is the `orderID`, which makes it a safe idempotency key. A signature one hour old was accepted.
- **P6:** the formula holds. Later live fills showed that it is taken once per fill and truncated to 5 decimals. The fee fields of the trade record are not usable.
- **P7:** no. The read-only endpoints answer without a valid key, so Astra can only verify it with the first transaction.
- **P8:** a subscribe message above about 64 KB is ignored without an error. In batches of 100, one connection carried 5000 assets.
- **P9:** no, a FAK order below the minimum size is accepted. A GTC order that executes at once was not tried.

## Run

Use a separate wallet with a few dollars on it (at least $5) that nothing else trades with.

1. Build the image from the repository root:

   ```sh
   docker build -f apps/backend/Dockerfile -t astra-backend .
   ```

2. Put the probe account into `.env.probes` (ignored by git) and restrict it with `chmod 600 .env.probes`:

   ```
   POLYMARKET_SIGNER_PRIVATE_KEY=<private key of the wallet's signer>
   POLYMARKET_SIGNER_ADDRESS=<address of that key>
   POLYMARKET_RELAYER_API_KEY=<Relayer API key>
   POLYMARKET_RELAYER_API_KEY_ADDRESS=<address the Relayer key belongs to>
   ```

   `latency` and `P8` need no account.

3. Run a probe:

   ```sh
   scripts/probes/run.sh latency
   scripts/probes/run.sh P4
   scripts/probes/run.sh all --max-risk-usd 3
   ```

`PROBE_IMAGE`, `PROBE_ENV_FILE` and `PROBE_OUT_DIR` change the image, the credentials file and the results directory.

Without Docker: `pnpm --filter @astra/backend probe latency`. It takes the same variables from the environment and never loads an env file itself.

| Flag                                                                                     | Meaning                                                |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `--max-risk-usd <n>`                                                                     | worst-case spend per probe, `0 < n ≤ 5` (default 5)    |
| `--market <condition id \| slug>`                                                        | use this market instead of scanning for a suitable one |
| `--complementary`                                                                        | P1: also try a match through the complementary token   |
| `--out <dir>`                                                                            | results directory (set by `run.sh`)                    |
| `--clob-url`, `--gamma-url`, `--data-url`, `--relayer-url`, `--ws-url`, `--geoblock-url` | other endpoints, for example a local fake              |

### Live smoke

```sh
LIVE_SMOKE=1 scripts/probes/run.sh smoke
```

It trades with the API key the bots use (key nonce 1), not with the probe key, and refuses to run without `LIVE_SMOKE=1`. It tests the connection, places a far BUY and cancels it by id, then buys about $1 on a tight market and sells it back. After each leg the fills are booked with the engine's own accounting code, and the booked cash and shares must equal the exchange balances exactly. Then it checks that no order is open, that the cash on chain matches, and that no secret reached a log line. Less than 0.01 share can stay in the wallet.

### Results

Each probe prints one line and writes `<start time>-<probe>.json`.

- **PASS**: answered, as Astra assumes.
- **FINDING**: answered, but not as assumed, or only in part.
- **BLOCKED**: could not run. The preflight failed, a key is missing, or no market fits.
- **FAIL**: an error, or a probe order is still open.

The exit code is 0 without a FAIL, 1 with one, 2 for wrong usage, and 130 or 143 after SIGINT or SIGTERM.

## Safety rules

`guard.ts` enforces them for every probe that places orders.

1. **Preflight.** The exchange reports that trading is allowed from this location, the account is not restricted to closing positions, the wallet has at least $5, and there is no open order. An order the probe did not place might be yours, so it stops there and touches nothing. The exchange lists orders per API key, so orders placed with another key of the same wallet are not seen: another reason for a separate wallet.
2. **Budget.** The worst case of all orders of a probe must fit into `--max-risk-usd`. A BUY counts in full, plus a fee allowance unless it is post-only. A SELL may only sell shares the probe bought.
3. **Hash first.** The order hash is recorded before the request is sent, so an order whose answer was lost can still be found and cancelled.
4. **Cleanup.** It runs after success, errors, SIGINT and SIGTERM. It cancels only the probe's own orders, by id, never with a cancel-all request, and then lists the open orders again. If one is still open, the probe fails and names it under `observations.cleanup.leftovers`: cancel it by hand.

## Credentials

- `docker` reads the env file itself. The values never pass through `run.sh`, the command line or the logs.
- The container runs as your user with a read-only file system, no capabilities and no privilege escalation. `--pull never` makes sure the keys only reach an image that is already on your machine.
- While the container runs, anyone who may use the Docker daemon can read its environment with `docker inspect`.
- Before anything is printed or saved, a scrubber removes the private key, the Relayer key, and the secret and passphrase of the exchange API key. The API key id stays, because it shows which key placed an order and is useless on its own. Results also contain wallet and order ids, so treat them as private.
