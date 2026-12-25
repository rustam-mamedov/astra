# Security policy

Astra holds wallet keys and places real orders when you run it in live mode. Please report anything that could expose
a key, bypass authentication or the risk checks, or make the engine trade in a way the operator did not ask for.

## Reporting a vulnerability

Use GitHub's private reporting: **Security → Report a vulnerability** on this repository. Do not open a public issue,
and do not include real keys, wallet addresses or account data in the report.

Include the commit, the steps to reproduce and what an attacker gains. This is a personal project without a response-time
guarantee; reports are handled on a best-effort basis. Only the latest commit on `main` is supported.

## What the code protects, and what it does not

- Wallet keys and API credentials are stored in Postgres with envelope encryption and are decrypted only in the engine
  process. The master key is kept outside the database. Anyone who has both the database and the master key has the
  wallets.
- The api process sees a wallet key once, when you submit it, and passes it to the engine encrypted. It has no access to
  the master key.
- There is one operator account. Astra has no roles and is not designed to be shared between people who do not trust each
  other.
- The host, its firewall and its backups are the operator's responsibility.

The design is described in [docs/architecture.md](docs/architecture.md).
