import { defineConfig } from "drizzle-kit";

/**
 * `pnpm db:generate` diffs `src/db/schema.ts` against `drizzle/` and writes a new migration. Partitioned
 * tables and SQL functions are custom migrations (`drizzle-kit generate --custom --name=<name>`).
 * No database connection is needed to generate.
 */
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  strict: true,
  verbose: true,
});
