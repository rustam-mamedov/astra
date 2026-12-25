#!/usr/bin/env node
/**
 * Creates the local dev environment of the backend (idempotent, never overwrites):
 * - `.env` from `.env.example`;
 * - throwaway dev secrets in `secrets/dev/` (gitignored, mode 600);
 * - a random admin password in `.astra-admin.dev` (gitignored) and its argon2id hash.
 * Secret values are never printed.
 */
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hash } from "argon2";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const secrets = join(root, "secrets", "dev");
mkdirSync(secrets, { recursive: true, mode: 0o700 });

const write = (path, value) => {
  if (existsSync(path)) return false;
  writeFileSync(path, `${value}\n`, { mode: 0o600 });
  return true;
};

if (!existsSync(join(root, ".env"))) {
  copyFileSync(join(root, ".env.example"), join(root, ".env"));
  console.log("created apps/backend/.env");
}
// Must match the dev-only default of docker-compose.dev.yml (ASTRA_DEV_PG_PASSWORD).
write(join(secrets, "postgres_password"), process.env.ASTRA_DEV_PG_PASSWORD ?? "astra-dev-only");
write(join(secrets, "command_transit_key"), randomBytes(32).toString("base64"));
write(join(secrets, "master_key"), randomBytes(32).toString("base64"));

const passwordFile = join(root, ".astra-admin.dev");
if (!existsSync(join(secrets, "admin_password_hash")) || !existsSync(passwordFile)) {
  const password = randomBytes(18).toString("base64url");
  writeFileSync(passwordFile, `${password}\n`, { mode: 0o600 });
  writeFileSync(join(secrets, "admin_password_hash"), `${await hash(password, { type: 2 })}\n`, { mode: 0o600 });
  console.log("created a dev admin password in apps/backend/.astra-admin.dev (user: admin)");
}
console.log("dev secrets ready in apps/backend/secrets/dev (gitignored)");
