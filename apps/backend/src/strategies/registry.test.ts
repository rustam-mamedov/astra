import { readFileSync } from "node:fs";
import { StrategyManifestSchema } from "@astra/shared";
import { describe, expect, it } from "vitest";
import {
  DEMO_STRATEGY_IDS,
  STRATEGIES,
  STRATEGY_VERSION_MISSING,
  compareVersions,
  getOfferedStrategy,
  getStrategy,
  offeredStrategies,
  getStrategyVersion,
  registeredVersions,
} from "./registry.js";

const pinned = JSON.parse(readFileSync(new URL("./pinned-versions.json", import.meta.url), "utf8")) as Record<
  string,
  string[]
>;

describe("strategy registry", () => {
  it("serves the latest version of each strategy", () => {
    expect(STRATEGIES.map((s) => `${s.id}@${s.version}`)).toEqual([
      "crypto-updown-momentum@1.2.0",
      "spread-market-maker@1.0.0",
      "favorite-near-resolution@1.0.0",
    ]);
    for (const s of STRATEGIES) expect(StrategyManifestSchema.safeParse(s).success).toBe(true);
    expect(getStrategy("spread-market-maker")?.name).toBe("Spread Market Maker");
    expect(getStrategy("nope")).toBeUndefined();
  });

  it("resolves a pinned version to its implementation", () => {
    const def = getStrategyVersion("favorite-near-resolution", "1.0.0");
    expect(def?.manifest.version).toBe("1.0.0");
    expect(typeof def?.create).toBe("function");
    expect(getStrategyVersion("favorite-near-resolution", "0.9.0")).toBeUndefined();
    expect(getStrategyVersion("nope", "1.0.0")).toBeUndefined();
  });

  it("every version a bot is pinned to is still registered", () => {
    const registered = new Set(registeredVersions().map((r) => `${r.id}@${r.version}`));
    const missing = Object.entries(pinned)
      .flatMap(([id, versions]) => versions.map((v) => `${id}@${v}`))
      .filter((k) => !registered.has(k));
    expect(missing, "pinned-versions.json lists versions this build no longer has").toEqual([]);
  });

  it("DEMO_STRATEGIES=off hides the demo strategies from the catalog; their pinned versions stay loadable", () => {
    expect([...DEMO_STRATEGY_IDS].every((id) => getStrategy(id) !== undefined)).toBe(true);
    expect(offeredStrategies(true)).toEqual(STRATEGIES);
    expect(offeredStrategies(false).filter((s) => DEMO_STRATEGY_IDS.has(s.id))).toEqual([]);
    expect(getOfferedStrategy("spread-market-maker", true)?.id).toBe("spread-market-maker");
    expect(getOfferedStrategy("spread-market-maker", false)).toBeUndefined();
    expect(getStrategyVersion("spread-market-maker", "1.0.0")).toBeDefined();
  });

  it("compares versions numerically", () => {
    expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.9.3", "1.0.0")).toBe(-1);
  });

  it("formats the missing-version message", () => {
    expect(STRATEGY_VERSION_MISSING("1.2.0")).toBe("Strategy version 1.2.0 is no longer available — clone the bot");
  });
});
