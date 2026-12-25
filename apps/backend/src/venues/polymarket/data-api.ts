import { SCALE } from "@astra/shared";
import { z } from "zod";
import { decOf, decOfRound, toMs } from "../json.js";
import type { HttpTransport } from "../transport.js";
import type { Address, ApprovalsState, Hex, VenuePosition } from "../types.js";
import { CONTRACTS, MAX_UINT256 } from "./constants.js";

/**
 * Data API v2 client. Shapes checked against the live API on 2026-09-26:
 * - every response is a `{ data }` envelope; lists add `pagination: { limit, offset, has_more,
 *   next_cursor }` and the next page is `?cursor=<next_cursor>` (opaque); the last page has
 *   `has_more: false, next_cursor: null`;
 * - positions are snake_case (`token_id`, `condition_id`, `current_size`, `negative_risk`, …) with JSON
 *   numbers; sizes are rounded to 4 decimals by the API (exact balances: `OnchainClient.tokenBalances`).
 *   Without a `status` filter the list holds current holdings (`OPEN` and `REDEEMABLE`);
 * - `/v2/resolutions?condition=<id,id,…>` (comma-joined, ≤ 20; `condition_id=` is accepted too):
 *   `payouts` are integers in 1e6 per share (`[1000000, 0]`), prices use the sentinel `"69"` for unset;
 * - `/v2/approvals?user=` → `{ address, chain_id, checked_at, contracts: [{ id, feature, token, spender,
 *   standard, amount?, approved }] }` with `amount` `"max"` / `"0"` for ERC-20 entries.
 */

export class DataApiFormatError extends Error {
  override readonly name = "DataApiFormatError";
}

/** Max page size of `/v2/positions` (reference client). */
export const POSITIONS_PAGE_MAX = 1000;
/** `/v2/resolutions` accepts at most 20 distinct condition ids. */
export const RESOLUTIONS_BATCH = 20;
const MAX_PAGES = 1000;

export type PositionStatusFilter = "OPEN" | "REDEEMABLE" | "CLOSED";

export interface PositionsOptions {
  status?: PositionStatusFilter;
  conditionIds?: readonly string[];
  pageSize?: number;
  signal?: AbortSignal;
}

export type ResolutionKind = "pending" | "resolved" | "canceled";

export interface Resolution {
  conditionId: Hex;
  questionId: Hex | null;
  /** Raw lifecycle status: `initialized`, `posed`, `proposed`, `challenged`, …, `resolved`. */
  status: string;
  /** `resolved` = a winner, `canceled` = equal payouts (50/50), `pending` = no final payouts yet. */
  kind: ResolutionKind;
  /** Payout per share of outcome 0 / 1, micros (`[1_000_000n, 0n]`); `null` until resolved. */
  payouts: [bigint, bigint] | null;
  /** Winning outcome index for `resolved`, else `null`. */
  winnerIndex: 0 | 1 | null;
  wasDisputed: boolean;
  resolvedAt: number | null;
  lastUpdatedAt: number | null;
  transactionHash: Hex | null;
}

export interface ApprovalEntry {
  id: string;
  feature: string;
  token: Address;
  spender: Address;
  standard: string;
  /** ERC-20 only: `"max"`, `"0"` or an amount as reported. */
  amount: string | null;
  approved: boolean;
}

export interface DataApprovals {
  address: Address;
  checkedAt: number | null;
  contracts: ApprovalEntry[];
  /** The subset Astra needs, in the on-chain shape. */
  state: ApprovalsState;
}

/* ---------------------------------------------------------------- schemas */

const hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const decLike = z.union([z.string(), z.number()], { error: "expected a decimal" });
const idLike = z.union([z.string(), z.number()]).transform(String);

const pageSchema = z.object({
  data: z.array(z.unknown()),
  pagination: z.object({ has_more: z.boolean(), next_cursor: z.string().min(1).nullable() }).loose(),
});

const rawPosition = z.object({
  token_id: idLike.pipe(z.string().regex(/^\d+$/)),
  condition_id: hex32,
  current_size: decLike,
  avg_price: decLike,
  current_price: decLike,
  current_value: decLike,
  outcome: z.string().nullish(),
  outcome_index: z.number().int().nullish(),
  redeemable: z.boolean(),
  negative_risk: z.boolean(),
  slug: z.string().nullish(),
  end_date: z.string().nullish(),
});

const rawResolution = z.object({
  condition_id: hex32,
  question_id: hex32.nullish(),
  status: z.string(),
  was_disputed: z.boolean().nullish(),
  payouts: z.array(decLike).nullish(),
  resolved_at: z.union([z.string(), z.number()]).nullish(),
  last_update_timestamp: z.union([z.string(), z.number()]).nullish(),
  transaction_hash: z.string().nullish(),
});

const rawApprovals = z.object({
  address,
  checked_at: z.string().nullish(),
  contracts: z.array(
    z.object({
      id: z.string(),
      feature: z.string().nullish(),
      token: address,
      spender: address,
      standard: z.string(),
      amount: z.union([z.string(), z.number()]).nullish(),
      approved: z.boolean(),
    }),
  ),
});

function parseWith<T>(schema: z.ZodType<T>, raw: unknown, what: string): T {
  const res = schema.safeParse(raw);
  if (!res.success) {
    const issues = res.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`).join("; ");
    throw new DataApiFormatError(`Malformed Data API ${what}: ${issues}`);
  }
  return res.data;
}

function envelope(body: unknown, what: string): unknown {
  if (!body || typeof body !== "object" || !("data" in body))
    throw new DataApiFormatError(`Data API ${what}: response without "data"`);
  return (body as { data: unknown }).data;
}

/** Marks (prices, values) are float-derived on the venue side: rounded half-even to micros. */
const mark = (v: unknown) => decOfRound(v, SCALE, "halfEven");

function strictDec(v: unknown, field: string): bigint {
  try {
    return decOf(v);
  } catch (e) {
    throw new DataApiFormatError(`Invalid ${field} ${JSON.stringify(v)}: ${(e as Error).message}`);
  }
}

/* ---------------------------------------------------------------- mappers */

export function toVenuePosition(raw: unknown): VenuePosition {
  const p = parseWith(rawPosition, raw, "position");
  return {
    assetId: p.token_id,
    conditionId: p.condition_id as Hex,
    size: strictDec(p.current_size, "current_size"),
    avgPrice: mark(p.avg_price),
    curPrice: mark(p.current_price),
    currentValue: mark(p.current_value),
    outcome: p.outcome ?? "",
    outcomeIndex: p.outcome_index ?? -1,
    redeemable: p.redeemable,
    negRisk: p.negative_risk,
    slug: p.slug ?? null,
    endDate: p.end_date ?? null,
  };
}

/** Payout in 1e6 per share → micros (same scale); integers only. */
function payoutOf(v: string | number): bigint {
  const s = String(v).trim();
  if (!/^\d+$/.test(s)) throw new DataApiFormatError(`Invalid payout ${JSON.stringify(v)}`);
  return BigInt(s);
}

export function toResolution(raw: unknown): Resolution {
  const r = parseWith(rawResolution, raw, "resolution");
  let payouts: [bigint, bigint] | null = null;
  if (r.payouts !== null && r.payouts !== undefined) {
    if (r.payouts.length !== 2) throw new DataApiFormatError(`Expected 2 payouts, got ${r.payouts.length}`);
    payouts = [payoutOf(r.payouts[0]), payoutOf(r.payouts[1])];
  }
  let kind: ResolutionKind = "pending";
  let winnerIndex: 0 | 1 | null = null;
  // `[0, 0]` is an unset report: a resolved condition always pays someone. Reading it as equal payouts would book
  // every share at half a dollar.
  if (r.status === "resolved" && payouts && payouts[0] + payouts[1] > 0n) {
    if (payouts[0] === payouts[1]) kind = "canceled";
    else {
      kind = "resolved";
      winnerIndex = payouts[0] > payouts[1] ? 0 : 1;
    }
  }
  return {
    conditionId: r.condition_id as Hex,
    questionId: (r.question_id ?? null) as Hex | null,
    status: r.status,
    kind,
    payouts,
    winnerIndex,
    wasDisputed: r.was_disputed ?? false,
    resolvedAt: toMs(r.resolved_at),
    lastUpdatedAt: toMs(r.last_update_timestamp),
    transactionHash:
      r.transaction_hash && /^0x[0-9a-fA-F]{64}$/.test(r.transaction_hash) ? (r.transaction_hash as Hex) : null,
  };
}

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function allowanceOf(e: ApprovalEntry | undefined): bigint {
  if (!e) return 0n;
  if (e.amount === "max") return MAX_UINT256;
  if (e.amount !== null && /^\d+$/.test(e.amount)) return BigInt(e.amount);
  // Amount in an unknown format: 1n stands for "approved, amount unknown" (`ok` only compares with 0).
  return e.approved ? 1n : 0n;
}

/** The approvals Astra needs, from the Data API list (the on-chain check stays authoritative). */
export function approvalsStateOf(entries: readonly ApprovalEntry[]): ApprovalsState {
  const erc20 = (spender: string) =>
    entries.find((e) => e.standard === "ERC20" && eq(e.token, CONTRACTS.pUSD) && eq(e.spender, spender));
  const erc1155 = (op: string) =>
    entries.some((e) => e.standard === "ERC1155" && eq(e.token, CONTRACTS.ctf) && eq(e.spender, op) && e.approved);
  const ex = erc20(CONTRACTS.exchange);
  const nrEx = erc20(CONTRACTS.negRiskExchange);
  const collateral = {
    exchange: ex?.approved ? allowanceOf(ex) : 0n,
    negRiskExchange: nrEx?.approved ? allowanceOf(nrEx) : 0n,
  };
  const ctf = {
    exchange: erc1155(CONTRACTS.exchange),
    negRiskExchange: erc1155(CONTRACTS.negRiskExchange),
    ctfAdapter: erc1155(CONTRACTS.ctfCollateralAdapter),
    negRiskAdapter: erc1155(CONTRACTS.negRiskCtfCollateralAdapter),
  };
  const ok = collateral.exchange > 0n && collateral.negRiskExchange > 0n && Object.values(ctf).every(Boolean);
  return { collateral, ctf, ok };
}

/* ---------------------------------------------------------------- client */

export class DataApiClient {
  constructor(private readonly transport: HttpTransport) {}

  /** Raw pages of `/v2/positions` (cursor pagination). */
  async *positionPages(user: string, opts: PositionsOptions = {}): AsyncGenerator<unknown[]> {
    const limit = Math.min(Math.max(1, opts.pageSize ?? POSITIONS_PAGE_MAX), POSITIONS_PAGE_MAX);
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await this.transport.get(
        "/v2/positions",
        { user, limit, status: opts.status, condition_id: opts.conditionIds?.join(","), cursor },
        { route: "GET /v2/positions", signal: opts.signal },
      );
      const body = parseWith(pageSchema, res.body, "positions page");
      if (body.data.length) yield body.data;
      const next = body.pagination.next_cursor;
      if (!body.pagination.has_more || next === null) return;
      if (seen.has(next)) throw new DataApiFormatError("Data API positions: cursor repeated");
      seen.add(next);
      cursor = next;
    }
    throw new DataApiFormatError(`Data API positions: more than ${MAX_PAGES} pages`);
  }

  /** All positions of `user` (every page), mapped to `VenuePosition`. */
  async positions(user: string, opts: PositionsOptions = {}): Promise<VenuePosition[]> {
    const out: VenuePosition[] = [];
    for await (const page of this.positionPages(user, opts)) for (const raw of page) out.push(toVenuePosition(raw));
    return out;
  }

  /** `/v2/value`: value of the open positions, micros. */
  async value(user: string, signal?: AbortSignal): Promise<bigint> {
    const res = await this.transport.get("/v2/value", { user }, { route: "GET /v2/value", signal });
    const data = parseWith(z.object({ value: decLike }), envelope(res.body, "value"), "value");
    return mark(data.value);
  }

  /** `/v2/resolutions?condition=…` in batches of 20; conditions the API does not know are absent. */
  async resolutions(conditionIds: readonly string[], signal?: AbortSignal): Promise<Resolution[]> {
    const ids = [...new Map(conditionIds.map((c) => [c.toLowerCase(), c])).values()];
    const out: Resolution[] = [];
    for (let i = 0; i < ids.length; i += RESOLUTIONS_BATCH) {
      const batch = ids.slice(i, i + RESOLUTIONS_BATCH);
      const res = await this.transport.get(
        "/v2/resolutions",
        { condition: batch.join(",") },
        { route: "GET /v2/resolutions", signal },
      );
      const data = envelope(res.body, "resolutions");
      if (!Array.isArray(data)) throw new DataApiFormatError("Data API resolutions: data is not an array");
      for (const raw of data) out.push(toResolution(raw));
    }
    return out;
  }

  /** `/v2/approvals?user=`: every approval the venue tracks plus the Astra subset. */
  async approvals(user: string, signal?: AbortSignal): Promise<DataApprovals> {
    const res = await this.transport.get("/v2/approvals", { user }, { route: "GET /v2/approvals", signal });
    const a = parseWith(rawApprovals, envelope(res.body, "approvals"), "approvals");
    const contracts: ApprovalEntry[] = a.contracts.map((c) => ({
      id: c.id,
      feature: c.feature ?? "",
      token: c.token as Address,
      spender: c.spender as Address,
      standard: c.standard,
      amount: c.amount === null || c.amount === undefined ? null : String(c.amount),
      approved: c.approved,
    }));
    return {
      address: a.address as Address,
      checkedAt: toMs(a.checked_at),
      contracts,
      state: approvalsStateOf(contracts),
    };
  }
}
