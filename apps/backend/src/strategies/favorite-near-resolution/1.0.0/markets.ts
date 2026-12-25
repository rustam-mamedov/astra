import type { StrategyMarket } from "@astra/shared";

/**
 * Binary markets close to resolution with a clear favorite; `id` is the conditionId, the comment is the market slug.
 *
 * A snapshot of the public Gamma API that expires within days: an ended market stays listed, but the wizard no longer
 * offers it. `scripts/pick-demo-markets.ts` picks a fresh list for a new strategy version.
 */
export const FAVORITE_MARKETS: readonly StrategyMarket[] = [
  // nfl-kc-mia-2026-09-27
  {
    id: "0xed537832cbf6774d5b54da06732b53ce6866d82941e593ca71292f8e247babc5",
    kind: "market",
    title: "Chiefs vs. Dolphins",
    category: "Sports",
    endDate: "2026-09-27T17:00:00.000Z",
    outcomes: ["Chiefs", "Dolphins"],
  },
  // will-bitcoin-reach-90k-in-september-2026
  {
    id: "0x69b547a99088602456fbce087cbc5a503c8b902b3ba58e8873aa771b0bee46a5",
    kind: "market",
    title: "Will Bitcoin reach $90,000 in September?",
    category: "Crypto",
    endDate: "2026-10-01T04:00:00.000Z",
    outcomes: ["Yes", "No"],
  },
  // mlb-lad-sf-2026-09-25
  {
    id: "0x011f39cabd286c89c2e25fd300da4f7f8ec14963fa914900b396cd94ee032088",
    kind: "market",
    title: "Los Angeles Dodgers vs. San Francisco Giants",
    category: "Sports",
    endDate: "2026-10-03T02:15:00.000Z",
    outcomes: ["Los Angeles Dodgers", "San Francisco Giants"],
  },
  // will-bitcoin-dip-to-80k-september-21-27-2026
  {
    id: "0xed0a3d999ef6b84f0a818610fac2a4cb162e6ccefe1c08470a00be4da6e29ffe",
    kind: "market",
    title: "Will Bitcoin dip to $80,000 September 21-27?",
    category: "Crypto",
    endDate: "2026-09-28T04:00:00.000Z",
    outcomes: ["Yes", "No"],
  },
  // f1-azerbaijan-grand-prix-winner-antonelli-2026-09-26
  {
    id: "0xaf6aa2ee5050534ade54a2d693ff071cdb441a01b473978150c2601fbf6510c6",
    kind: "market",
    title: "Will Kimi Antonelli win the 2026 F1 Azerbaijan Grand Prix?",
    category: "Sports",
    endDate: "2026-10-03T11:00:00.000Z",
    outcomes: ["Yes", "No"],
  },
  // trump-renames-ai-by-september-30
  {
    id: "0x56fda0f04440ef5a2b8f4cb1d33e256f0e28d5cb635d812b1314c8078a0a1b1d",
    kind: "market",
    title: "Trump renames AI by September 30?",
    category: "Politics",
    endDate: "2026-10-01T03:59:00.000Z",
    outcomes: ["Yes", "No"],
  },
  // will-ethereum-reach-2900-in-september-2026
  {
    id: "0x0fe470e17378b445d9266e050767fb902b878846f4ce9ea0f0f1e0687b4b271b",
    kind: "market",
    title: "Will Ethereum reach $2,900 in September?",
    category: "Crypto",
    endDate: "2026-10-01T04:00:00.000Z",
    outcomes: ["Yes", "No"],
  },
  // unl-smr-fin-2026-09-26-smr
  {
    id: "0xcd8009f9adc8244d02b35f239bb8897aeeae7e01198a6610ae14157f60012781",
    kind: "market",
    title: "Will San Marino win on 2026-09-26?",
    category: "Sports",
    endDate: "2026-09-26T16:00:00.000Z",
    outcomes: ["Yes", "No"],
  },
  // elon-musk-of-tweets-september-24-september-26-2026-0-39
  {
    id: "0x51fd360a220141a6b4f0fc2a231eacca4ea7f4f8718877ddc9d43b6c9a52c3be",
    kind: "market",
    title: "Will Elon Musk post <40 tweets from September 24 to September 26, 2026?",
    category: "Politics",
    endDate: "2026-09-26T16:00:00.000Z",
    outcomes: ["Yes", "No"],
  },
  // bitcoin-above-82k-on-september-27-2026
  {
    id: "0x004a761afdf9540443259ce2fbaa9e88c251b59e50c926eb2d8cb99827ff5b74",
    kind: "market",
    title: "Will the price of Bitcoin be above $82,000 on September 27?",
    category: "Crypto",
    endDate: "2026-09-27T16:00:00.000Z",
    outcomes: ["Yes", "No"],
  },
  // fif-aus-bra-2026-09-29-total-1pt5
  {
    id: "0x0d7a682ca84532b6611ca0ddd9452d269d17e22d1e1b4f3bdddfaec82f09fa18",
    kind: "market",
    title: "Australia vs. Brazil: O/U 1.5",
    category: "Sports",
    endDate: "2026-09-29T10:00:00.000Z",
    outcomes: ["Over", "Under"],
  },
  // bitcoin-above-82k-on-september-28-2026
  {
    id: "0x2e08e1ebf21e4cd06d7ec57bc26ce50062084e075b121a9337526651b8c1d9c9",
    kind: "market",
    title: "Will the price of Bitcoin be above $82,000 on September 28?",
    category: "Crypto",
    endDate: "2026-09-28T16:00:00.000Z",
    outcomes: ["Yes", "No"],
  },
  // ufc-rao-rau2-2026-09-26-rosas-jr-win-by-ko-tko
  {
    id: "0x74ffe0ff400fe88c34b6ee08ef34be7ad66a1bff4d489a3b27e752f94cba31ba",
    kind: "market",
    title: "Will Raul Rosas Jr. win by KO or TKO?",
    category: "Sports",
    endDate: "2026-09-27T03:59:59.999Z",
    outcomes: ["Yes", "No"],
  },
  // will-ethereum-reach-2800-september-21-27-2026-from-september-22
  {
    id: "0x79861124e6d96766e9241d1095abc2dea32226791fc4dcbde600d9cc9d0f9c4b",
    kind: "market",
    title: "Will Ethereum reach $2,800 September 21-27?",
    category: "Crypto",
    endDate: "2026-09-28T04:00:00.000Z",
    outcomes: ["Yes", "No"],
  },
  // unl-eng-esp-2026-09-26-spread-away-2pt5
  {
    id: "0xe24a92c76d416d6235076b7f54cc5e7d19f2abdbd075bd6738a02be4901297d2",
    kind: "market",
    title: "England vs. Spain — Spread: Spain (-2.5)",
    category: "Sports",
    endDate: "2026-09-26T18:45:00.000Z",
    outcomes: ["Spain", "England"],
  },
  // will-the-us-announce-a-diesel-export-ban-by-september-30
  {
    id: "0x6691f3b28720cfb48594a8560331ce008c7af7ee39e3ac7432e015ea97a1aba9",
    kind: "market",
    title: "Will the US announce a diesel export ban by September 30?",
    category: "Politics",
    endDate: "2026-10-01T03:59:00.000Z",
    outcomes: ["Yes", "No"],
  },
];
