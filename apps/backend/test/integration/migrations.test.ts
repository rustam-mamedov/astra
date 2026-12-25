import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createDb, type DbHandle } from "../../src/db/client.js";
import { MIGRATIONS_DIR, runMigrations } from "../../src/db/migrate.js";
import { dropPartitionsBefore, ensurePartitions } from "../../src/db/partitions.js";

let h: DbHandle;
beforeAll(() => {
  h = createDb({ DATABASE_URL: inject("databaseUrl"), DATABASE_POOL_MAX: 2 });
});
afterAll(() => h.close());

const rows = <T>(q: ReturnType<typeof sql>) => h.db.execute(q) as unknown as Promise<T[]>;

describe("migrations", () => {
  it("create the relational and partitioned tables", async () => {
    const tables = (
      await rows<{ t: string }>(sql`select tablename as t from pg_tables where schemaname = 'public'`)
    ).map((r) => r.t);
    for (const t of [
      "accounts",
      "bots",
      "markets",
      "orders",
      "trades",
      "positions",
      "notifications",
      "settings",
      "system_state",
    ]) {
      expect(tables).toContain(t);
    }
    const parents = (await rows<{ t: string }>(sql`select relname as t from pg_class where relkind = 'p'`)).map(
      (r) => r.t,
    );
    expect(parents).toEqual(expect.arrayContaining(["bot_logs", "equity_points", "activity"]));
  });

  it("are idempotent (a second run under the advisory lock is a no-op)", async () => {
    await runMigrations(h);
    const [r] = await rows<{ n: string }>(sql`select count(*)::text as n from drizzle.__drizzle_migrations`);
    expect(Number(r?.n)).toBeGreaterThanOrEqual(2);
  });

  it("a comment edited in an already applied file changes nothing on an existing database", async () => {
    const applied = () => rows(sql`select id, hash, created_at from drizzle.__drizzle_migrations order by id`);
    const before = await applied();
    const dir = await mkdtemp(join(tmpdir(), "astra-mig-"));
    try {
      await cp(MIGRATIONS_DIR, dir, { recursive: true });
      for (const f of (await readdir(dir)).filter((n) => n.endsWith(".sql"))) {
        await writeFile(join(dir, f), `-- reworded\n${await readFile(join(dir, f), "utf8")}`);
      }
      await runMigrations(h, dir);
      expect(await applied()).toEqual(before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("seed the singleton rows", async () => {
    const [s] = await rows<{ id: number; timezone: string }>(sql`select id, timezone from settings`);
    expect(s?.id).toBe(1);
    expect(await rows(sql`select 1 from system_state`)).toHaveLength(1);
  });

  it("maintain daily and monthly partitions", async () => {
    const future = new Date(Date.now() + 40 * 86_400_000);
    const created = await ensurePartitions(h.db, future);
    expect(created).toBeGreaterThan(0);
    expect(await ensurePartitions(h.db, future)).toBe(0);
    const d = future.toISOString().slice(0, 10).replaceAll("-", "");
    const [p] = await rows<{ n: string }>(
      sql`select count(*)::text as n from pg_class where relname = ${`bot_logs_p${d}`}`,
    );
    expect(p?.n).toBe("1");

    // Rows land in the partition of their day; a write outside the window fails loudly (no DEFAULT partition).
    const insert = (ts: string) =>
      h.sql`insert into bot_logs (id, bot_id, ts, level, category, message)
        values (gen_random_uuid(), gen_random_uuid(), ${ts}::timestamptz, 'INFO', 'SYSTEM', 'x')`;
    await insert(new Date().toISOString());
    await expect(insert("1999-01-01T00:00:00Z")).rejects.toThrow(/no partition of relation "bot_logs"/);

    const dropped = await dropPartitionsBefore(h.db, "bot_logs", new Date(Date.now() + 20 * 86_400_000));
    expect(dropped).toBeGreaterThan(0);
    // Today's partitions went with them: restore the window for the files that run after this one.
    await ensurePartitions(h.db);
  });

  it("0005 adds the paper tables and widens kind / mode", async () => {
    const tables = (
      await rows<{ t: string }>(sql`select tablename as t from pg_tables where schemaname = 'public'`)
    ).map((r) => r.t);
    for (const t of PAPER_TABLES) expect(tables).toContain(t);
    const [acc] = await h.sql`insert into accounts (id, name, wallet_address, wallet_type, signer_address, secrets_mask)
      values (gen_random_uuid(), ${`m-${Date.now()}`}, ${`0xm${Date.now().toString(16)}`}, 'EOA', '0x1', '{"privateKey":"x","relayerApiKey":"x"}')
      returning id, kind`;
    // A live account left behind on a failure would reach the engine of the next files.
    try {
      expect(acc?.kind).toBe("live");
      await expect(h.sql`update accounts set kind = 'demo' where id = ${acc?.id}`).rejects.toThrow(/accounts_kind_ck/);
      await expect(h.sql`insert into paper_meta (id, epoch) values (2, 0)`).rejects.toThrow(/paper_meta_singleton_ck/);
      expect(await h.sql`select id, epoch from paper_meta`).toEqual([{ id: 1, epoch: 0n }]);
      // pending is signed (a BUY's cash delta is negative until CONFIRMED).
      const addr = `0xp${Date.now().toString(16)}`;
      await h.sql`insert into paper_wallets (address, cash_micros, pending_micros) values (${addr}, 10000000, -4080000)`;
      await expect(h.sql`update paper_wallets set cash_micros = -1 where address = ${addr}`).rejects.toThrow(
        /paper_wallets_money_ck/,
      );
      await h.sql`delete from paper_wallets where address = ${addr}`;
      const defs = await rows<{ name: string; def: string }>(
        sql`select conname as name, pg_get_constraintdef(oid) as def from pg_constraint
          where conname in ('bots_mode_ck', 'markets_taker_delay_mode_ck') order by conname`,
      );
      expect(defs.map((d) => d.name)).toEqual(["bots_mode_ck", "markets_taker_delay_mode_ck"]);
      expect(defs[0]?.def).toContain("'paper'");
      expect(defs[1]?.def).toContain("'async'");
    } finally {
      await h.sql`delete from accounts where id = ${acc?.id}`;
    }
  });

  it("0005 applies on a populated 0004 database (additive, defaults)", async () => {
    const dbName = `m0004_${Date.now()}`;
    await h.sql.unsafe(`create database ${dbName}`);
    const url = new URL(inject("databaseUrl"));
    url.pathname = `/${dbName}`;
    const old = createDb({ DATABASE_URL: url.toString(), DATABASE_POOL_MAX: 2 });
    const dir = await mkdtemp(join(tmpdir(), "astra-mig-"));
    try {
      // The migrations before paper accounts (0000–0004).
      await cp(MIGRATIONS_DIR, dir, { recursive: true });
      const journalPath = join(dir, "meta", "_journal.json");
      const journal = JSON.parse(await readFile(journalPath, "utf8")) as { entries: { idx: number }[] };
      journal.entries = journal.entries.filter((e) => e.idx < 5);
      await writeFile(journalPath, JSON.stringify(journal));
      await runMigrations(old, dir);
      const accountId = "01900000-0000-7000-8000-000000000001";
      await old.sql`insert into accounts (id, name, wallet_address, wallet_type, signer_address, secrets_mask)
        values (${accountId}, 'Main', '0xabc', 'EOA', '0xdef', '{"privateKey":"x","relayerApiKey":"x"}')`;
      await old.sql`insert into bots (id, name, account_id, strategy_id, strategy_version, params, risk)
        values ('01900000-0000-7000-8000-000000000002', 'B1', ${accountId}, 's', '1', '{}', '{}')`;

      await runMigrations(old);
      const [a] = await old.sql`select kind from accounts`;
      expect(a?.kind).toBe("live");
      const [b] = await old.sql`select mode, promoted_from from bots`;
      expect(b).toMatchObject({ mode: "live", promoted_from: null });
      // SET LOCAL did not outlive the migration transaction on the pooled connections.
      for (let i = 0; i < 2; i++) {
        const [lt] = await old.sql`show lock_timeout`;
        expect(lt?.lock_timeout).toBe("0");
      }
    } finally {
      await old.close();
      await rm(dir, { recursive: true, force: true });
      await h.sql.unsafe(`drop database if exists ${dbName} with (force)`);
    }
  });

  it("0007 adds bot groups on a populated 0006 database: one group per bot, unique names, cascades", async () => {
    const dbName = `m0006_${Date.now()}`;
    await h.sql.unsafe(`create database ${dbName}`);
    const url = new URL(inject("databaseUrl"));
    url.pathname = `/${dbName}`;
    const old = createDb({ DATABASE_URL: url.toString(), DATABASE_POOL_MAX: 2 });
    const dir = await mkdtemp(join(tmpdir(), "astra-mig-"));
    try {
      await cp(MIGRATIONS_DIR, dir, { recursive: true });
      const journalPath = join(dir, "meta", "_journal.json");
      const journal = JSON.parse(await readFile(journalPath, "utf8")) as { entries: { idx: number }[] };
      journal.entries = journal.entries.filter((e) => e.idx < 7);
      await writeFile(journalPath, JSON.stringify(journal));
      await runMigrations(old, dir);
      const accountId = "01900000-0000-7000-8000-000000000001";
      const [b1, b2] = ["01900000-0000-7000-8000-000000000002", "01900000-0000-7000-8000-000000000003"];
      await old.sql`insert into accounts (id, name, wallet_address, wallet_type, signer_address, secrets_mask)
        values (${accountId}, 'Main', '0xabc', 'EOA', '0xdef', '{"privateKey":"x","relayerApiKey":"x"}')`;
      for (const id of [b1, b2]) {
        await old.sql`insert into bots (id, name, account_id, strategy_id, strategy_version, params, risk)
          values (${id}, ${id}, ${accountId}, 's', '1', '{}', '{}')`;
      }

      await runMigrations(old);
      const [g1, g2] = ["01900000-0000-7000-8000-0000000000a1", "01900000-0000-7000-8000-0000000000a2"];
      await old.sql`insert into bot_groups (id, name) values (${g1}, 'Core'), (${g2}, 'Exp')`;
      await expect(old.sql`insert into bot_groups (id, name) values (gen_random_uuid(), 'CORE')`).rejects.toThrow(
        /bot_groups_name_uq/,
      );
      await expect(old.sql`insert into bot_groups (id, name) values (gen_random_uuid(), '')`).rejects.toThrow(
        /bot_groups_name_ck/,
      );
      await old.sql`insert into bot_group_members (bot_id, group_id) values (${b1}, ${g1}), (${b2}, ${g1})`;
      // One group per bot.
      await expect(old.sql`insert into bot_group_members (bot_id, group_id) values (${b1}, ${g2})`).rejects.toThrow(
        /duplicate key/,
      );
      // A deleted group leaves its bots in none; a deleted bot leaves its group.
      await old.sql`delete from bots where id = ${b2}`;
      expect(await old.sql`select bot_id from bot_group_members`).toEqual([{ bot_id: b1 }]);
      await old.sql`delete from bot_groups where id = ${g1}`;
      expect(await old.sql`select bot_id from bot_group_members`).toEqual([]);
      expect(await old.sql`select id from bots`).toEqual([{ id: b1 }]);
      for (let i = 0; i < 2; i++) {
        const [lt] = await old.sql`show lock_timeout`;
        expect(lt?.lock_timeout).toBe("0");
      }
    } finally {
      await old.close();
      await rm(dir, { recursive: true, force: true });
      await h.sql.unsafe(`drop database if exists ${dbName} with (force)`);
    }
  });
});

const PAPER_TABLES = [
  "paper_meta",
  "paper_wallets",
  "paper_positions",
  "paper_orders",
  "paper_claims",
  "paper_trades",
  "paper_resolutions",
  "paper_ledger",
];
