import type { Market } from "@astra/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarketLink, polymarketUrl, shortMarketId } from "./market-link";

const CID = "0x9405859d227ff4066390d79c2090000000000000000000000000000000c209";
const market = (over: Partial<Market> = {}): Market => ({
  id: CID,
  eventSlug: "btc-updown-15m-1790376300",
  title: "Bitcoin Up or Down - September 30, 10:45AM-11:00AM ET",
  category: "Crypto",
  outcomes: ["Up", "Down"],
  prices: {},
  endDate: "2026-09-30T15:00:00.000Z",
  status: "open",
  tickSize: "0.01",
  minOrderSize: "5",
  ...over,
});

describe("MarketLink", () => {
  it("opens the event page on Polymarket in a new tab", () => {
    const html = renderToStaticMarkup(<MarketLink id={CID} market={market()} />);
    expect(html).toContain('href="https://polymarket.com/event/btc-updown-15m-1790376300"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain(">Bitcoin Up or Down - September 30, 10:45AM-11:00AM ET<");
  });

  it("shows a plain title without an event slug", () => {
    const html = renderToStaticMarkup(<MarketLink id={CID} market={market({ eventSlug: undefined })} />);
    expect(html).not.toContain("<a");
    expect(html).toContain(">Bitcoin Up or Down");
  });

  it("shows the short id, muted, while the market is not loaded", () => {
    const html = renderToStaticMarkup(<MarketLink id={CID} market={undefined} />);
    expect(html).toContain(">0x9405…c209<");
    expect(html).toContain(`title="${CID}"`);
    expect(html).toContain("text-muted-foreground");
  });

  it("keeps non-hex ids and builds no url without a slug", () => {
    expect(shortMarketId("fed-cuts-rates-october")).toBe("fed-cuts-rates-october");
    expect(polymarketUrl(undefined)).toBeUndefined();
    expect(polymarketUrl({ eventSlug: "a b" })).toBe("https://polymarket.com/event/a%20b");
  });
});
