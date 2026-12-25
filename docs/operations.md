# Operations

How to run Astra after it is installed. Installation, updates and rollback are in [deploy/README.md](../deploy/README.md). All names here are examples.

You operate this yourself. It trades with your wallet, and there is no support and no warranty. Start in simulation or with paper accounts.

## Before you go live

- `VENUE_MODE=live` is set on purpose. The default is `sim`, which sends no real orders.
- The master key is backed up outside the server. Without it the stored account credentials cannot be read, and every account must be connected again.
- `ALLOWED_IPS` limits who can open the site.
- `POLYGON_RPC_URLS` has at least two endpoints of your own.
- Postgres is dumped regularly. The stack makes no backups.
- The wallet holds only what you are ready to lose.

At startup and then every hour the engine asks Polymarket whether trading is allowed from the server's location. Until the first answer, live orders are refused with `Server location is not confirmed yet`. When trading is not allowed, live accounts go to `error`.

## Set up the shell

The commands below run on the server as the deploy user and use this helper:

```sh
cd /opt/astra
export ASTRA_TAG="$(cat .deployed)"
dc() { docker compose -p astra -f "releases/$ASTRA_TAG/docker-compose.yml" --env-file astra.env "$@"; }
```

Do not deploy while you work with a stopped engine. A deploy starts it again.

## Daily checks

```sh
dc ps
dc logs --since 10m api engine
tail .deployed.history
dc exec engine node -e "fetch('http://127.0.0.1:9464/healthz').then(r=>r.text()).then(console.log)"
```

The engine serves Prometheus metrics on port 9464 (`/metrics`), only inside the internal Docker network. These deserve an alert:

| Metric                                                    | Meaning                                                                  |
| --------------------------------------------------------- | ------------------------------------------------------------------------ |
| `astra_engine_ready`                                      | 0: the engine does not trade                                             |
| `astra_ws_connected`                                      | Lower than usual: a connection for market data or account events is down |
| `astra_invariant_violations_total`                        | More than 0: accounting does not add up. Pause the bots and look         |
| `astra_persister_deadletter_total`                        | More than 0: Postgres refused a record, see [below](#dead-letters)       |
| `astra_persister_queue_size`                              | Growing: Postgres is slow or down                                        |
| `astra_latency_seconds`, `astra_event_loop_delay_seconds` | Compare with the budgets in [benchmarks.md](benchmarks.md)               |

## Stop trading

**Kill switch** (dashboard): pauses all running bots and cancels their orders. With the option to close positions it stops the bots and sells what they hold. When an account cannot trade at that moment, for example because it is in `error`, its bots are halted too, but their orders or positions may stay open. The dashboard names these bots. Check them on Polymarket itself. Until you dismiss the kill switch, starting a bot needs an extra confirmation.

**Stop the engine**: `dc stop engine`. Resting orders are not cancelled at once: after a quick restart the engine takes them over again. If it stays down, Polymarket cancels them because the heartbeats stop.

**Paper trading only**: set `PAPER_ENABLED=false` in `astra.env`, then `dc up -d --no-deps engine`. Paper accounts show an error and their data stays. Live bots resume after the restart.

## Rotate the master key

Every account has its own data key, which is encrypted with the master key. A rotation encrypts only the data keys again. The engine must be stopped:

```sh
dc stop engine
(
  cd secrets && umask 077 &&
    test ! -e astra_master_key.previous && # exists: an earlier rotation did not finish
    openssl rand -base64 32 > astra_master_key.new &&
    cp -p astra_master_key astra_master_key.previous &&
    mv astra_master_key.new astra_master_key
) && dc run --rm --no-deps -T \
  -v /opt/astra/secrets/astra_master_key.previous:/run/secrets/previous:ro \
  -e ASTRA_MASTER_KEY_PREVIOUS_FILE=/run/secrets/previous \
  engine node dist/scripts/rotate-master-key.js < /dev/null
echo "exit code $?"
```

- **Exit code 0**: run `dc up -d engine`, check that all accounts are connected, back up the new key and delete `astra_master_key.previous`.
- **Exit code 1**: the log names the accounts that could not be read. Keep both files. While the old one exists, the block above does not run again.

## Other secrets

| Secret                    | How to replace it                                                                                              |
| ------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Login password            | See [deploy/README.md](../deploy/README.md). All sessions end                                                  |
| Command transit key       | Write a new `openssl rand -base64 32` to the file and restart api and engine together                          |
| Postgres, Redis passwords | Change it in the service and in both copies under `secrets/`, then restart the stack                           |
| Polymarket API key        | The engine derives it again when the exchange rejects it once. After a second rejection, reconnect the account |

## When something fails

| What you see                              | What the engine does                                                                                                                                                                     | What you do                                                                                   |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Engine crashed                            | Restarts, reads its order journal, asks the exchange about open orders, resumes bots                                                                                                     | Read the log. Nothing else if the accounts are connected                                      |
| Postgres is down                          | Keeps running and queues its writes. Buy orders are refused when the queue gets too long. Pause, stop, cancel and the kill switch still work, but the dashboard may answer with an error | Use the kill switch if you want to be safe. Bring Postgres back before you restart the engine |
| Redis is down                             | Goes on trading. The dashboard gets no data and cannot send commands                                                                                                                     | Bring Redis back                                                                              |
| Exchange is down or restarting            | New orders are rejected or become `unknown`. Orders for a market with old data are refused                                                                                               | Wait, or use the kill switch. The strategies decide themselves when to try again              |
| Order in state `unknown`                  | Its answer was lost. The engine keeps asking the exchange and keeps the money reserved                                                                                                   | Nothing. Do not place it again by hand                                                        |
| Balance or position differs from exchange | Shows it on the account page                                                                                                                                                             | Run _Sync_. If it stays, pause the bots of the account and compare with the exchange          |
| Account in `error`                        | Its bots do not trade                                                                                                                                                                    | Read the message on the account page. Usually the credentials must be updated                 |
| Paper trading unavailable                 | Restarts the paper worker with growing delays                                                                                                                                            | Read the log. Live trading goes on                                                            |

### Dead letters

When Postgres refuses a record for good, for example because of a constraint, the engine writes it to `deadletter.ndjson` in the journal volume and goes on. Fix the cause first. Then list what would be applied:

```sh
dc stop engine
dc run --rm --no-deps -T engine node dist/scripts/replay-deadletter.js < /dev/null
```

Read the list, run the command again with `--apply`, then `dc up -d engine`. Applied records move to `deadletter.replayed.ndjson`. Three kinds are skipped:

- **Records of a failed command.** The engine already undid the command in memory and reported an error. Applying them could create a bot that never existed. `--command-records` applies them anyway.
- **Bot totals.** They would overwrite newer values. `--bot-updates` applies them anyway.
- **Rows that are already newer in the database.**

A record that depends on another dead letter fails in the dry run with code `23503`, but works with `--apply`.

### Redemption failed

The engine redeems winning shares after a market is resolved and tries a failed one again after 10 minutes. To force it:

```sh
dc stop engine
dc run --rm --no-deps -T engine node dist/scripts/retry-redeem.js --apply < /dev/null
dc up -d engine
```

If it keeps failing, look for `redeem attempt failed` in the engine log.

### The server is lost

Install again. Restore the Postgres dump and the master key before you start the engine. Bots that were running at the time of the dump start again on their own. The engine compares every account with the exchange, but it does not know which bot placed an order after the dump. Those shares appear as unattributed.

Without a dump, connect the accounts again and create the bots again. Your money and shares are in the wallet, not on the server.

Never run two installations with the same wallet. Only one engine may trade it, and the lock that ensures this lives in the Redis of one installation.
