import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixture, mockHttp, type MockHttp } from "../../../test/helpers/polymarket-http.js";
import { parseJson } from "../json.js";
import { MAX_UINT256 } from "./constants.js";
import {
  DataApiClient,
  DataApiFormatError,
  POSITIONS_PAGE_MAX,
  RESOLUTIONS_BATCH,
  approvalsStateOf,
  toResolution,
  toVenuePosition,
  type ApprovalEntry,
} from "./data-api.js";

const ORIGIN = "https://data-api.polymarket.com";
const USER = "0xabcdabcdabcdabcdabcdabcdabcdabcdabcdabcd";

type Raw = Record<string, unknown>;
const positionsRaw = (): { data: Raw[]; pagination: Raw } => parseJson(fixture("data-positions.json")) as never;
const resolutionsRaw = (): Raw[] => (parseJson(fixture("data-resolutions.json")) as { data: Raw[] }).data;
/** The fixture stores the venue's `token` field as `erc20`: secret scanners read a hex value next to "token" as a leaked key. */
const approvalsRaw = (): { data: { contracts: Raw[] } & Raw } => {
  const raw = parseJson(fixture("data-approvals.json")) as { data: { contracts: Raw[] } & Raw };
  raw.data.contracts = raw.data.contracts.map(({ erc20, ...rest }) => ({ ...rest, token: erc20 }));
  return raw;
};

describe("toVenuePosition", () => {
  it("maps the v2 snake_case shape; sizes strict, marks in micros", () => {
    const [open, redeemable] = positionsRaw().data.map(toVenuePosition);
    expect(open).toEqual({
      assetId: "32338220190071351435772801779725302244575775216413325951443816017994629993401",
      conditionId: "0xa467b14d51f01b957109d9cbb1d6c124fab2a089d52ed8f471d23c2812e743b7",
      size: 1_000_250_000n,
      avgPrice: 40_000n,
      curPrice: 43_500n,
      currentValue: 43_510_900n,
      outcome: "Yes",
      outcomeIndex: 0,
      redeemable: false,
      negRisk: false,
      slug: "xi-jinping-out-before-2027",
      endDate: "2027-01-01",
    });
    expect(redeemable).toMatchObject({
      size: 100_000_000n,
      outcome: "No",
      outcomeIndex: 1,
      curPrice: 1_000_000n,
      currentValue: 100_000_000n,
      redeemable: true,
      negRisk: true,
    });
  });

  it("rounds float-derived marks half-even and rejects a size beyond micros", () => {
    const raw = positionsRaw().data[0];
    expect(toVenuePosition({ ...raw, avg_price: "0.1234565", current_value: "0.1234575" })).toMatchObject({
      avgPrice: 123_456n,
      currentValue: 123_458n,
    });
    expect(toVenuePosition({ ...raw, current_price: 0, current_value: 0 })).toMatchObject({
      curPrice: 0n,
      currentValue: 0n,
    });
    expect(() => toVenuePosition({ ...raw, current_size: "1.0000001" })).toThrow(DataApiFormatError);
    expect(() => toVenuePosition({ ...raw, token_id: "0xabc" })).toThrow(DataApiFormatError);
    expect(() => toVenuePosition({ ...raw, redeemable: undefined })).toThrow(DataApiFormatError);
  });
});

describe("toResolution", () => {
  it("maps a pending (posed) and a resolved condition", () => {
    const [posed, resolved] = resolutionsRaw().map(toResolution);
    expect(posed).toEqual({
      conditionId: "0xa467b14d51f01b957109d9cbb1d6c124fab2a089d52ed8f471d23c2812e743b7",
      questionId: "0x1d925c6933062c2e38031293612d8680ffa097c5d3ba2f87a8ecc565bd47183e",
      status: "posed",
      kind: "pending",
      payouts: null,
      winnerIndex: null,
      wasDisputed: false,
      resolvedAt: null,
      lastUpdatedAt: 1_751_574_957_000,
      transactionHash: "0x1111111111111111111111111111111111111111111111111111111111111111",
    });
    expect(resolved).toMatchObject({
      status: "resolved",
      kind: "resolved",
      payouts: [1_000_000n, 0n],
      winnerIndex: 0,
      questionId: null,
      resolvedAt: Date.parse("2026-09-25T20:01:27Z"),
    });
  });

  it("classifies the second outcome winning and equal payouts as canceled", () => {
    const resolved = resolutionsRaw()[1];
    expect(toResolution({ ...resolved, payouts: [0, 1_000_000] })).toMatchObject({
      kind: "resolved",
      winnerIndex: 1,
    });
    expect(toResolution({ ...resolved, payouts: [500_000, 500_000] })).toMatchObject({
      kind: "canceled",
      winnerIndex: null,
      payouts: [500_000n, 500_000n],
    });
    // Zero payouts are not a 50/50 split: nothing has been reported yet.
    expect(toResolution({ ...resolved, payouts: [0, 0] })).toMatchObject({ kind: "pending", winnerIndex: null });
    // Payouts reported before the final status stay pending.
    expect(toResolution({ ...resolved, status: "proposed" })).toMatchObject({
      kind: "pending",
      winnerIndex: null,
    });
  });

  it("rejects malformed payouts", () => {
    const resolved = resolutionsRaw()[1];
    expect(() => toResolution({ ...resolved, payouts: [1_000_000] })).toThrow(DataApiFormatError);
    expect(() => toResolution({ ...resolved, payouts: ["0.5", "0.5"] })).toThrow(DataApiFormatError);
    expect(() => toResolution({ ...resolved, condition_id: "0x12" })).toThrow(DataApiFormatError);
  });
});

describe("approvalsStateOf", () => {
  const entries = (): ApprovalEntry[] =>
    approvalsRaw().data.contracts.map((c) => ({
      id: c.id as string,
      feature: (c.feature as string) ?? "",
      token: c.token as never,
      spender: c.spender as never,
      standard: c.standard as string,
      amount: c.amount === undefined || c.amount === null ? null : String(c.amount),
      approved: c.approved as boolean,
    }));

  it("is ok for the fully approved wallet (addresses compared case-insensitively)", () => {
    expect(approvalsStateOf(entries())).toEqual({
      collateral: { exchange: MAX_UINT256, negRiskExchange: MAX_UINT256 },
      ctf: { exchange: true, negRiskExchange: true, ctfAdapter: true, negRiskAdapter: true },
      ok: true,
    });
  });

  it("is not ok with a missing allowance or operator approval", () => {
    const noAllowance = entries().map((e) =>
      e.id === "UsdcNegRiskExchange" ? { ...e, amount: "0", approved: false } : e,
    );
    expect(approvalsStateOf(noAllowance)).toMatchObject({
      collateral: { negRiskExchange: 0n },
      ok: false,
    });
    const noOperator = entries().filter((e) => e.id !== "CtfCollateralAdapterIsApprovedForAll");
    expect(approvalsStateOf(noOperator)).toMatchObject({
      ctf: { ctfAdapter: false, exchange: true },
      ok: false,
    });
    expect(approvalsStateOf([])).toMatchObject({
      collateral: { exchange: 0n, negRiskExchange: 0n },
      ok: false,
    });
  });

  it("reads numeric amounts and treats an unknown format as approved-amount-unknown", () => {
    const numeric = entries().map((e) =>
      e.id === "UsdcExchange"
        ? { ...e, amount: "123" }
        : e.id === "UsdcNegRiskExchange"
          ? { ...e, amount: "1.5e6" }
          : e,
    );
    expect(approvalsStateOf(numeric).collateral).toEqual({ exchange: 123n, negRiskExchange: 1n });
  });
});

describe("DataApiClient", () => {
  let http: MockHttp;
  let data: DataApiClient;
  beforeEach(() => {
    http = mockHttp(ORIGIN, "data");
    data = new DataApiClient(http.transport);
  });
  afterEach(async () => {
    http.agent.assertNoPendingInterceptors();
    await http.agent.close();
  });
  const q = (i: number) => new URL(http.seen[i], ORIGIN).searchParams;

  it("paginates positions with the v2 envelope and cursor", async () => {
    const first = positionsRaw();
    const cursor = first.pagination.next_cursor as string;
    const last = {
      data: [{ ...first.data[0], token_id: "1", outcome: "No", outcome_index: 1 }],
      pagination: { limit: 2, offset: 2, has_more: false, next_cursor: null },
    };
    http.on(
      (u) => u.pathname === "/v2/positions" && !u.searchParams.has("cursor"),
      200,
      fixture("data-positions.json"),
    );
    http.on((u) => u.pathname === "/v2/positions" && u.searchParams.get("cursor") === cursor, 200, last);
    const out = await data.positions(USER, {
      pageSize: 2,
      status: "OPEN",
      conditionIds: ["0xa", "0xb"],
    });
    expect(out.map((p) => p.assetId)).toEqual([first.data[0].token_id, first.data[1].token_id, "1"]);
    expect(Object.fromEntries(q(0))).toEqual({
      user: USER,
      limit: "2",
      status: "OPEN",
      condition_id: "0xa,0xb",
    });
    expect(Object.fromEntries(q(1))).toMatchObject({ user: USER, limit: "2", cursor });
  });

  it("clamps the page size and stops on a null cursor even if has_more is set", async () => {
    http.on((u) => u.pathname === "/v2/positions", 200, {
      data: [],
      pagination: { has_more: true, next_cursor: null },
    });
    expect(await data.positions(USER, { pageSize: 5000 })).toEqual([]);
    expect(q(0).get("limit")).toBe(String(POSITIONS_PAGE_MAX));
  });

  it("rejects a repeated cursor and a page without pagination", async () => {
    const page = { data: [], pagination: { has_more: true, next_cursor: "same" } };
    http.on((u) => u.pathname === "/v2/positions", 200, page, 2);
    await expect(data.positions(USER)).rejects.toThrow(/cursor repeated/);
    http.on((u) => u.pathname === "/v2/positions", 200, { data: [] });
    await expect(data.positions(USER)).rejects.toThrow(DataApiFormatError);
  });

  it("reads the portfolio value", async () => {
    http.on((u) => u.pathname === "/v2/value", 200, fixture("data-value.json"));
    http.on((u) => u.pathname === "/v2/value", 200, '{"data":{"value":12.3456785}}');
    expect(await data.value(USER)).toBe(143_510_900n);
    expect(await data.value(USER)).toBe(12_345_678n);
    expect(q(0).get("user")).toBe(USER);
  });

  it("queries resolutions comma-joined in batches of 20, deduplicated case-insensitively", async () => {
    const ids = Array.from({ length: 25 }, (_, i) => `0x${i.toString(16).padStart(64, "0")}`);
    http.on((u) => u.pathname === "/v2/resolutions", 200, fixture("data-resolutions.json"));
    http.on((u) => u.pathname === "/v2/resolutions", 200, { data: [] });
    const out = await data.resolutions([...ids, ids[3].toUpperCase().replace("0X", "0x")]);
    expect(out.map((r) => r.kind)).toEqual(["pending", "resolved"]);
    expect(q(0).get("condition")?.split(",")).toEqual(ids.slice(0, RESOLUTIONS_BATCH));
    expect(q(1).get("condition")?.split(",")).toEqual(ids.slice(RESOLUTIONS_BATCH));
    expect(await data.resolutions([])).toEqual([]);
  });

  it("reads approvals with the Astra subset", async () => {
    http.on(
      (u) => u.pathname === "/v2/approvals" && u.searchParams.get("user") === USER,
      200,
      JSON.stringify(approvalsRaw()),
    );
    const a = await data.approvals(USER);
    expect(a.address).toBe(USER);
    expect(a.checkedAt).toBe(Date.parse("2026-09-25T23:00:35Z"));
    expect(a.contracts).toHaveLength(23);
    expect(a.contracts.find((c) => c.id === "PerpsPusdDeposit")).toMatchObject({
      amount: "0",
      approved: false,
    });
    expect(a.contracts.find((c) => c.id === "CtfExchangeIsApprovedForAll")?.amount).toBeNull();
    expect(a.state.ok).toBe(true);
  });

  it("rejects a body without the data envelope", async () => {
    http.on((u) => u.pathname === "/v2/approvals", 200, { address: USER, contracts: [] });
    await expect(data.approvals(USER)).rejects.toThrow(/without "data"/);
  });
});
