import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { generateSimSession } from "../venues/sim/replay/generate.js";
import { toNdjson } from "../venues/sim/replay/records.js";
import { FIXTURE_IDENTITIES } from "./sim-fixture-identities.js";

const USAGE = `Writes the synthetic session the exchange simulator replays (offline, the same bytes for the same options).

Usage (from apps/backend):
  node --conditions=development --import @swc-node/register/esm-register src/scripts/gen-sim-fixture.ts [options]

Options:
  --seed N         Seed of the price paths, books and trades (default: 1)
  --boundary SEC   Unix time of the 15-minute boundary in the middle of the session, a multiple of 900
  --out FILE       Output file (default: fixtures/sim-basic.ndjson in the repository)
`;

function options() {
  try {
    const { values } = parseArgs({
      options: {
        help: { type: "boolean", short: "h", default: false },
        seed: { type: "string", default: "1" },
        boundary: { type: "string" },
        out: { type: "string", default: resolve(import.meta.dirname, "../../../../fixtures/sim-basic.ndjson") },
      },
    });
    const seed = Number(values.seed);
    const boundary = values.boundary === undefined ? undefined : Number(values.boundary);
    if (!Number.isInteger(seed)) throw new Error(`--seed: expected an integer, got ${values.seed}`);
    if (boundary !== undefined && !(Number.isInteger(boundary) && boundary > 0 && boundary % 900 === 0))
      throw new Error(`--boundary: expected a multiple of 900, got ${values.boundary}`);
    return { help: values.help, seed, boundary, out: resolve(values.out) };
  } catch (err) {
    console.error(`${(err as Error).message}\nTry --help.`);
    process.exit(2);
  }
}

const { help, seed, boundary, out } = options();
if (help) {
  console.log(USAGE);
  process.exit(0);
}

// The Yes/No markets take the ids of real markets from the strategies' lists, so a bot can select them in the simulator.
const session = generateSimSession({
  seed,
  boundarySec: boundary,
  identities: FIXTURE_IDENTITIES,
});
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, toNdjson(session.records));
const bySource = session.records.reduce<Record<string, number>>(
  (acc, r) => ((acc[r.source] = (acc[r.source] ?? 0) + 1), acc),
  {},
);
console.log(`${out}: ${session.records.length} records over ${(session.endMs - session.startMs) / 1000} s`, bySource);
for (const [k, m] of Object.entries(session.markets)) console.log(`  ${k.padEnd(8)} ${m.slug}  ${m.conditionId}`);
