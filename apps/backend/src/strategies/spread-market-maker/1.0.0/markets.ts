import type { StrategyMarket } from "@astra/shared";

/**
 * Liquid long-dated binary markets for market making; `id` is the conditionId, the comment is the market slug.
 *
 * A snapshot of the public Gamma API that expires: an ended market stays listed, but the wizard no longer offers it.
 * `scripts/pick-demo-markets.ts` picks a fresh list for a new strategy version.
 */
export const MM_MARKETS: readonly StrategyMarket[] = [
  // will-manchester-city-win-the-2026-27-english-premier-league-epl-championship-20260701200428761
  {
    id: "0x86e8f678e6cebb9596ffbb5a736b2ff9f36b12905d5b65b1556329c28533c7a1",
    kind: "market",
    title: "Will Manchester City win the 2026-27 English Premier League (EPL) Championship?",
    category: "Sports",
    endDate: "2027-05-30T23:59:00.000Z",
    outcomes: ["Yes", "No"],
  },
  // will-there-be-no-change-in-fed-interest-rates-after-the-october-2026-meeting-20260617190324031
  {
    id: "0xdf9bf27ee5757c55b44b8b9826ddc9ec3a8809aa3278634c45edbb7fc8f1a3e3",
    kind: "market",
    title: "Will there be no change in Fed interest rates after the October 2026 meeting?",
    category: "Economics",
    endDate: "2026-10-29T03:59:00.000Z",
    outcomes: ["Yes", "No"],
  },
  // will-ethereum-dip-to-2000-by-december-31-2026-from-august-24
  {
    id: "0xb7e5cbd9d857bc23b5d7937aebaef0465bdf4c7f1d119d18c84ed43fdf5c91fd",
    kind: "market",
    title: "Will Ethereum dip to $2,000 by December 31, 2026?",
    category: "Crypto",
    endDate: "2027-01-01T05:00:00.000Z",
    outcomes: ["Yes", "No"],
  },
  // will-anthropic-ipo-by-december-31-2026-546-128-719
  {
    id: "0xb40b0cd531184a1e436d23ca898e1590418187b116f387158753d1adb9853e47",
    kind: "market",
    title: "Will Anthropic IPO by December 31, 2026?",
    category: "Finance",
    endDate: "2027-07-01T00:00:00.000Z",
    outcomes: ["Yes", "No"],
  },
  // will-real-madrid-win-the-2026-27-uefa-champions-league-championship-20260701202025561
  {
    id: "0x3f67a0bbef53b112984c3fe112b98ade275b2f7aa7e3c44e7bc61ff0ed55d899",
    kind: "market",
    title: "Will Real Madrid win the 2026-27 UEFA Champions League Championship?",
    category: "Sports",
    endDate: "2027-05-30T23:59:00.000Z",
    outcomes: ["Yes", "No"],
  },
  // will-there-be-no-change-in-fed-interest-rates-after-the-december-2026-meeting-20260729232808635
  {
    id: "0x723822eb2b143cee54c0bd7c1efba322b21f0051984c266df8879c394f1011c0",
    kind: "market",
    title: "Will there be no change in Fed interest rates after the December 2026 meeting?",
    category: "Economics",
    endDate: "2026-12-09T23:59:00.000Z",
    outcomes: ["Yes", "No"],
  },
  // variational-fdv-above-1b-one-day-after-launch-636-229-681
  {
    id: "0x88b2827dd9bb9b3ebd4f229561a7606bd2bbdedbf3dfbb9c563e1e7dd2673747",
    kind: "market",
    title: "Variational FDV above $1B one day after launch?",
    category: "Crypto",
    endDate: "2028-01-01T05:00:00.000Z",
    outcomes: ["Yes", "No"],
  },
  // will-anthropics-market-cap-be-between-1pt75t-and-2pt0t-at-market-close-on-ipo-day
  {
    id: "0xdded1086ea6aca11f88b997328ff3b0f5bb9374e5ecb450422c862f67c9f3cbe",
    kind: "market",
    title: "Will Anthropic's market cap be between $1.75T and $2.0T at market close on IPO day?",
    category: "Finance",
    endDate: "2028-01-01T04:59:00.000Z",
    outcomes: ["Yes", "No"],
  },
];
