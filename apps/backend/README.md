# Astra backend

One package, three processes:

| Process   | Entry point           | Does                                                                                               |
| --------- | --------------------- | -------------------------------------------------------------------------------------------------- |
| `api`     | `src/main.api.ts`     | REST under `/api/v1`, login, socket.io. Reads Postgres, sends commands to the engine through Redis |
| `engine`  | `src/main.engine.ts`  | Market data, strategies, orders, accounting. The only writer of trading state, one instance        |
| `migrate` | `src/main.migrate.ts` | Applies the SQL migrations and exits                                                               |

How they work together is described in [docs/architecture.md](../../docs/architecture.md). To run them on a server, see [deploy/README.md](../../deploy/README.md).

## Run locally

You need Node.js 24 or newer, pnpm (`corepack enable` or `npm install -g pnpm`) and Docker. From the root of the repository:

```sh
pnpm install
docker compose -f docker-compose.dev.yml up -d --wait   # Postgres and Redis on 127.0.0.1
pnpm dev:all                                            # migrations, api, engine and the web interface
```

Open http://localhost:5173 and log in as `admin`. The password is in `apps/backend/.astra-admin.dev`.

`pnpm dev:backend` starts the backend alone. The first start creates three gitignored things and never overwrites them: `apps/backend/.env` (from `.env.example`), throwaway secrets in `apps/backend/secrets/dev/`, and the admin password.

The engine runs with `VENUE_MODE=sim`: real public market data, simulated fills, no real orders. To work without a connection to Polymarket, replay the generated sample: set `SIM_DATA=replay:../../fixtures/sim-basic.ndjson` and `SIM_REPLAY_LOOP=true` in `.env`.

The api listens on port 3000, the engine serves `/healthz` and `/metrics` on port 9464. If port 5432 or 6379 is taken, start the containers with `ASTRA_DEV_PG_PORT` or `ASTRA_DEV_REDIS_PORT` and change `DATABASE_URL` or `REDIS_URL` in `.env`.

To stop and delete the data:

```sh
docker compose -f docker-compose.dev.yml down -v
```

## Tests

| Command (in the root) | Runs                                                                               | Docker |
| --------------------- | ---------------------------------------------------------------------------------- | ------ |
| `pnpm check`          | Formatting, lint, types, unit tests, build                                         | no     |
| `pnpm test`           | Unit, integration and end-to-end tests. Postgres and Redis start in testcontainers | yes    |
| `pnpm test:e2e`       | Only the end-to-end tests: api and engine against a simulated exchange             | yes    |
| `pnpm bench:engine`   | Engine latency benchmark, see [docs/benchmarks.md](../../docs/benchmarks.md)       | yes    |

One file: `pnpm --filter @astra/backend exec vitest run --project unit src/api`.

## Configuration

[src/config/env.ts](src/config/env.ts) lists every setting with its default. [.env.example](.env.example) holds the ones you need locally. A process with an invalid configuration logs the problems and exits with code 78.

A secret can be given directly (`X`) or as a file (`X_FILE`). The self-hosted stack mounts files under `/run/secrets`.

| Secret                | Used by     | Format           |
| --------------------- | ----------- | ---------------- |
| `DATABASE_PASSWORD`   | all         | text             |
| `REDIS_PASSWORD`      | api, engine | text             |
| `ADMIN_PASSWORD_HASH` | api         | argon2id hash    |
| `COMMAND_TRANSIT_KEY` | api, engine | 32 bytes, base64 |
| `ASTRA_MASTER_KEY`    | engine      | 32 bytes, base64 |

## Database

The schema is [src/db/schema.ts](src/db/schema.ts). After a change, `pnpm db:generate` writes a migration to `drizzle/` and `pnpm db:migrate` applies it. Partitioned tables and SQL functions are written by hand (`drizzle-kit generate --custom`). Raise the `astra.schema` label in the [Dockerfile](Dockerfile) with every migration. Once paper accounts exist, `deploy.sh` refuses images below its `SCHEMA_FLOOR`; raise the floor only when older code must not run against the new schema.

## HTTP api

The routes, request schemas and response types are in [packages/shared/src/http.ts](../../packages/shared/src/http.ts).

- **Session.** `POST /auth/login` sets the cookie `astra_sid`: `HttpOnly`, `SameSite=Strict`, and `Secure` when `PUBLIC_ORIGIN` is https. Redis holds only a hash of the token. A session ends after `SESSION_TTL_DAYS` without use, on logout, and when the password changes. Five login attempts per minute are allowed per address.
- **Writes.** Every request other than GET needs the header `X-Astra-Client: web`. Requests that move money or create something with money also need `Idempotency-Key: <uuid>`. A retry with the same key does not run twice.
- **Errors.** The body is always `{"error":{"code","message","details?"}}`. `API_ERROR_STATUS` maps each code to its status.
- **Values.** Money and prices are decimal strings. Paged lists return `{items,nextCursor}`.
- **Health.** `/healthz` says that the process is alive. `/readyz` returns 503 unless Postgres, Redis and the engine all answer. `/metrics` is for Prometheus and answers 404 to requests that came through the proxy.

## Realtime

```ts
const socket = io(`${origin}/rt`, { path: "/socket.io", transports: ["websocket"], withCredentials: true });
const { seq } = await socket.emitWithAck("subscribe", { channel: `bot:${id}` });
```

The handshake needs the session cookie and an `Origin` equal to `PUBLIC_ORIGIN`. Channels are listed in [packages/shared/src/realtime.ts](../../packages/shared/src/realtime.ts).

Events arrive as `{channel, seq: {epoch, n}, event}`. Apply an event when its epoch equals the one in the acknowledgement and `n` is higher than the last one. After a gap or a new epoch, load the data over HTTP again and subscribe again. Frequent snapshots (`metrics`, `markets`) carry no new `n`; they are sent at most every 250 ms and skipped for a client that cannot keep up.

## Layout

| Directory           | Contents                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------- |
| `src/api`           | Login, guards, routes, read models, realtime, scheduled jobs                                        |
| `src/engine`        | Market data, execution, risk, accounting, persistence, the strategy SDK                             |
| `src/strategies`    | Example strategies, one directory per released version ([guide](../../docs/strategies.md))          |
| `src/venues`        | Polymarket client, simulated exchange, paper trading, price feeds                                   |
| `src/bus`           | Commands, replies and events over Redis, engine lock, heartbeat                                     |
| `src/backtest`      | Backtests that run the production engine on recorded data (`pnpm --filter @astra/backend backtest`) |
| `src/crypto`        | Encryption of account keys                                                                          |
| `src/probes`        | Small programs that check how the exchange really behaves ([guide](../../scripts/probes/README.md)) |
| `src/db`, `drizzle` | Schema, queries, migrations                                                                         |
| `src/config`        | Settings                                                                                            |
| `src/scripts`       | Maintenance commands, see [docs/operations.md](../../docs/operations.md)                            |
| `bench`             | Latency benchmarks                                                                                  |
| `test`              | Integration and end-to-end tests, fake exchange servers, the stack for the browser tests            |
