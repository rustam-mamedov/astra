#!/usr/bin/env node
/**
 * `pnpm dev:backend`: dev init → migrations → api + engine with watch, `VENUE_MODE=sim`.
 * Postgres and Redis come from `docker compose -f docker-compose.dev.yml up -d`.
 */
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const env = {
  ...process.env,
  NODE_ENV: process.env.NODE_ENV ?? "development",
  VENUE_MODE: process.env.VENUE_MODE ?? "sim",
};
const children = new Set();

const run = (name, args, { wait = false } = {}) =>
  new Promise((res, rej) => {
    const child = spawn("pnpm", ["run", "--silent", ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    children.add(child);
    const prefix = (stream, out) =>
      stream.on("data", (buf) => {
        for (const line of buf.toString().split("\n")) if (line) out.write(`[${name}] ${line}\n`);
      });
    prefix(child.stdout, process.stdout);
    prefix(child.stderr, process.stderr);
    child.on("exit", (code) => {
      children.delete(child);
      if (wait) code === 0 ? res() : rej(new Error(`${name} exited with ${code}`));
      else if (!stopping) {
        console.error(`[${name}] exited with ${code}`);
        stop(code ?? 1);
      }
    });
    if (!wait) res();
  });

let stopping = false;
function stop(code = 0) {
  stopping = true;
  for (const c of children) c.kill("SIGTERM");
  setTimeout(() => process.exit(code), 500).unref();
  if (children.size === 0) process.exit(code);
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

try {
  await run("init", ["dev:init"], { wait: true });
  await run("migrate", ["db:migrate"], { wait: true });
  await run("api", ["dev:api"]);
  await run("engine", ["dev:engine"]);
} catch (err) {
  console.error(String(err));
  stop(1);
}
