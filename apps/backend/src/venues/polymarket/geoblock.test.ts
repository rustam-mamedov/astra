import { MockAgent } from "undici";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixture } from "../../../test/helpers/polymarket-http.js";
import { VenueError } from "../errors.js";
import { checkGeoblock, geoblockLogFields, geoblockTransport, GeoblockFormatError, parseGeoblock } from "./geoblock.js";

// Synthetic fixture (documentation IP 203.0.113.7, user-assigned country "ZZ"): the shape of the live response, not this host's data.
const body = () => JSON.parse(fixture("geoblock.json")) as Record<string, unknown>;

describe("parseGeoblock", () => {
  it("parses the live shape", () => {
    expect(parseGeoblock(body())).toEqual({
      blocked: false,
      country: "ZZ",
      region: "00",
      ip: "203.0.113.7",
    });
    expect(parseGeoblock({ ...body(), blocked: true, country: "US", region: "NY" })).toMatchObject({
      blocked: true,
      country: "US",
    });
  });

  it("tolerates missing location fields but requires a boolean `blocked`", () => {
    expect(parseGeoblock({ blocked: true })).toEqual({
      blocked: true,
      country: "",
      region: "",
      ip: null,
    });
    expect(() => parseGeoblock({ ...body(), blocked: "false" })).toThrow(GeoblockFormatError);
    expect(() => parseGeoblock({ country: "ZZ" })).toThrow(GeoblockFormatError);
    expect(() => parseGeoblock(null)).toThrow(GeoblockFormatError);
  });

  it("log fields never carry the IP", () => {
    const fields = geoblockLogFields(parseGeoblock(body()));
    expect(fields).toEqual({ blocked: false, country: "ZZ", region: "00" });
    expect(JSON.stringify(fields)).not.toContain("203.0.113.7");
  });
});

describe("checkGeoblock", () => {
  let agent: MockAgent;
  beforeEach(() => {
    agent = new MockAgent();
    agent.disableNetConnect();
  });
  afterEach(async () => {
    agent.assertNoPendingInterceptors();
    await agent.close();
  });

  it("GETs /api/geoblock through the geoblock transport", async () => {
    agent
      .get("https://polymarket.com")
      .intercept({ path: "/api/geoblock", method: "GET" })
      .reply(200, fixture("geoblock.json"), {
        headers: { "content-type": "application/json" },
      });
    expect(await checkGeoblock(geoblockTransport(agent))).toMatchObject({
      blocked: false,
      country: "ZZ",
    });
  });

  it("throws a VenueError on an HTTP error", async () => {
    agent.get("https://polymarket.com").intercept({ path: "/api/geoblock", method: "GET" }).reply(503, "{}");
    await expect(checkGeoblock(geoblockTransport(agent))).rejects.toBeInstanceOf(VenueError);
  });

  it("accepts a fetch-like function", async () => {
    const urls: string[] = [];
    const ok = async (url: string) => {
      urls.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({ blocked: true, country: "US", region: "CA", ip: "198.51.100.1" }),
      };
    };
    expect(await checkGeoblock(ok)).toMatchObject({ blocked: true, country: "US" });
    expect(urls).toEqual(["https://polymarket.com/api/geoblock"]);
    const down = async () => ({ ok: false, status: 502, json: async () => ({}) });
    await expect(checkGeoblock(down)).rejects.toBeInstanceOf(VenueError);
  });
});
