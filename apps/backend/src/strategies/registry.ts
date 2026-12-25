import { StrategyManifestSchema, defaultParams, type StrategyManifest } from "@astra/shared";
import { safeParseStrategyParams, type StrategyDefinition } from "../engine/strategy-sdk/index.js";
import momentum_1_0_0 from "./crypto-updown-momentum/1.0.0/index.js";
import momentum_1_1_0 from "./crypto-updown-momentum/1.1.0/index.js";
import momentum_1_1_1 from "./crypto-updown-momentum/1.1.1/index.js";
import momentum_1_2_0 from "./crypto-updown-momentum/1.2.0/index.js";
import favorites_1_0_0 from "./favorite-near-resolution/1.0.0/index.js";
import marketMaker_1_0_0 from "./spread-market-maker/1.0.0/index.js";

/**
 * Strategies known to this build (DEC-022). Every version lives at `strategies/<id>/<version>/index.ts` and is
 * never edited once released: a change is a new version directory registered here. A bot is pinned to its
 * `strategyVersion`; a pinned version must stay registered (`pinned-versions.json`, checked by the unit test).
 *
 * The api serves `/strategies` from the latest version of each id (`STRATEGIES`); the engine loads the pinned
 * implementation with `getStrategyVersion`.
 */
// Each definition is typed by its own params; the registry only needs the manifest and `create`.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDefinition = StrategyDefinition<any>;

/** [path id, path version, definition]. The path must match the manifest. */
const VERSIONS: readonly (readonly [string, string, AnyDefinition])[] = [
  ["crypto-updown-momentum", "1.0.0", momentum_1_0_0],
  ["crypto-updown-momentum", "1.1.0", momentum_1_1_0],
  ["crypto-updown-momentum", "1.1.1", momentum_1_1_1],
  ["crypto-updown-momentum", "1.2.0", momentum_1_2_0],
  ["spread-market-maker", "1.0.0", marketMaker_1_0_0],
  ["favorite-near-resolution", "1.0.0", favorites_1_0_0],
];

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** `-1 / 0 / 1` for two `x.y.z` versions. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Validates the table at import: a broken manifest fails the build's tests and the process start, not a bot. */
function load(entries: typeof VERSIONS): Map<string, Map<string, AnyDefinition>> {
  const byId = new Map<string, Map<string, AnyDefinition>>();
  for (const [id, version, def] of entries) {
    const where = `strategies/${id}/${version}`;
    const res = StrategyManifestSchema.safeParse(def.manifest);
    if (!res.success) throw new Error(`${where}: invalid manifest: ${res.error.message}`);
    if (def.manifest.id !== id || def.manifest.version !== version) {
      throw new Error(`${where}: manifest says ${def.manifest.id}@${def.manifest.version}`);
    }
    if (!SEMVER.test(version)) throw new Error(`${where}: version must be x.y.z`);
    const defaults = safeParseStrategyParams(def.manifest, defaultParams(def.manifest.params));
    if (!defaults.ok) {
      throw new Error(
        `${where}: defaults do not satisfy the params: ${defaults.issues.map((i) => `${i.key}: ${i.message}`).join("; ")}`,
      );
    }
    const versions = byId.get(id) ?? new Map<string, AnyDefinition>();
    if (versions.has(version)) throw new Error(`${where}: registered twice`);
    versions.set(version, def);
    byId.set(id, versions);
  }
  return byId;
}

const REGISTRY = load(VERSIONS);

const latest = (versions: Map<string, AnyDefinition>): AnyDefinition =>
  [...versions.values()].reduce((a, b) => (compareVersions(b.manifest.version, a.manifest.version) > 0 ? b : a));

/** Latest manifest of each strategy, in registration order (the `/strategies` catalog). */
export const STRATEGIES: readonly StrategyManifest[] = [...REGISTRY.values()].map((v) => latest(v).manifest);

/** Latest manifest of a strategy. */
export const getStrategy = (id: string): StrategyManifest | undefined => STRATEGIES.find((s) => s.id === id);

/**
 * Strategies that serve mainly as SDK examples and as load for the tests and the sim stack. `DEMO_STRATEGIES=off` hides
 * them from the catalog: a hidden strategy can't back a new bot; a bot already pinned to it keeps running.
 */
export const DEMO_STRATEGY_IDS: ReadonlySet<string> = new Set(["spread-market-maker", "favorite-near-resolution"]);

/** The strategies offered for new bots (`/strategies`, the wizard, bot create). */
export const offeredStrategies = (demo: boolean): readonly StrategyManifest[] =>
  demo ? STRATEGIES : STRATEGIES.filter((s) => !DEMO_STRATEGY_IDS.has(s.id));

/** An offered strategy's latest manifest. */
export const getOfferedStrategy = (id: string, demo: boolean): StrategyManifest | undefined =>
  offeredStrategies(demo).find((s) => s.id === id);

/** The implementation a bot is pinned to; `undefined` if the version is gone (see `STRATEGY_VERSION_MISSING`). */
export const getStrategyVersion = (id: string, version: string): AnyDefinition | undefined =>
  REGISTRY.get(id)?.get(version);

/** Every registered `id@version`, sorted. */
export const registeredVersions = (): { id: string; version: string }[] =>
  [...REGISTRY]
    .flatMap(([id, versions]) => [...versions.keys()].map((version) => ({ id, version })))
    .sort((a, b) => a.id.localeCompare(b.id) || compareVersions(a.version, b.version));

/** A bot pinned to a version this build no longer has cannot start (`ACTION_NOT_ALLOWED`). */
export const STRATEGY_VERSION_MISSING = (version: string): string =>
  `Strategy version ${version} is no longer available — clone the bot`;
