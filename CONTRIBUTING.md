# Contributing

Bug reports and small, focused pull requests are welcome. For a larger change, open an issue first, so that we can agree
on the approach before you spend time on it.

## Setup

You need Node.js 24 or newer, [pnpm](https://pnpm.io) (`corepack enable` or `npm install -g pnpm`; the exact version is
pinned in `package.json`) and Docker for the integration and end-to-end tests.

```sh
pnpm install
pnpm dev        # the dashboard on http://localhost:5173, with an in-browser demo backend
```

[apps/backend/README.md](apps/backend/README.md) explains how to run the backend.

## Checks

CI runs all of these. Before you open a pull request, run `pnpm check` (formatting, lint, types, unit tests and build, no
Docker) and the tests that your change touches.

| Command                                         | What it checks                                                      |
| ----------------------------------------------- | ------------------------------------------------------------------- |
| `pnpm typecheck`, `pnpm lint`                   | Types and lint rules                                                |
| `pnpm format:check`                             | Formatting; `pnpm format` fixes it                                  |
| `pnpm test:unit`                                | Unit tests, without Docker or a network                             |
| `pnpm --filter @astra/backend test:integration` | Persistence and commands against real Postgres and Redis (Docker)   |
| `pnpm test:e2e`                                 | The engine and the api as real processes with a fake venue (Docker) |
| `pnpm --filter @astra/frontend e2e`             | The dashboard in a browser against the simulated exchange (Docker)  |

The browser tests need Chromium once: `pnpm --filter @astra/frontend exec playwright install chromium`. They use the ports
3000 and 4173; `E2E_PORT` replaces the second one.

No test needs an exchange account, and none may use one.

## Rules for the trading code

- Money is never a floating-point number. Use the branded `bigint` types from
  [decimal.ts](packages/shared/src/decimal.ts), and name the rounding mode of every division.
- Nothing on the path from a market event to an order may block or `await` on the engine thread.
- A published strategy version is immutable, because stored bots refer to it by `id@version`. Change behaviour in a new
  version directory. [docs/strategies.md](docs/strategies.md) shows how.
- A fix in execution, accounting or recovery comes with a test that fails without it.
- A decision that a reader would question belongs in [docs/decisions.md](docs/decisions.md).

Never put real keys, wallet addresses, balances or account data into code, fixtures, issues or logs. Report security
problems as described in [SECURITY.md](SECURITY.md).
