import { FAVORITE_MARKETS } from "../strategies/favorite-near-resolution/1.0.0/markets.js";
import { MM_MARKETS } from "../strategies/spread-market-maker/1.0.0/markets.js";
import type { SimSessionOptions } from "../venues/sim/replay/generate.js";
import type { Hex } from "../venues/types.js";

const identity = (list: typeof MM_MARKETS) => {
  const m = list.find((x) => x.kind === "market" && x.outcomes?.[0] === "Yes");
  if (!m) throw new Error("no Yes/No market in the strategy list");
  return { conditionId: m.id as Hex, question: m.title };
};

/**
 * Ids and titles for the `mm` / `fav` markets of the synthetic session: the first Yes/No market of the Spread Market
 * Maker and Favorite Near Resolution lists. Those strategies only trade the markets of their lists.
 */
export const FIXTURE_IDENTITIES: NonNullable<SimSessionOptions["identities"]> = {
  mm: identity(MM_MARKETS),
  fav: identity(FAVORITE_MARKETS),
};
