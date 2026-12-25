import { randomBytes } from "node:crypto";
import { ONE, parseDec } from "@astra/shared";
import type { Sql } from "postgres";
import { getAddress } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import type { Address, Hex, OrderType, Side, VenueMarket } from "../../src/venues/types.js";
import type { SimApiKey } from "../../src/venues/sim/wallets.js";
import type { PaperKey } from "../../src/venues/paper/types.js";

/** Shared fixtures of the paper venue integration tests. */

export const d = (s: string) => parseDec(s);
export const lv = (price: string, size: string) => ({ price: d(price), size: d(size) });
const hex = (n: number) => `0x${randomBytes(n).toString("hex")}`;
const tokenId = () => BigInt(`0x${randomBytes(30).toString("hex")}`).toString();

/** A fresh market (own condition / token ids: resolutions and market rows are permanent). */
export function freshMarket(o: Partial<VenueMarket> & { outcomes?: [string, string] } = {}): VenueMarket {
  const [a, b] = o.outcomes ?? ["Yes", "No"];
  const { outcomes: _o, ...rest } = o;
  return {
    conditionId: hex(32) as Hex,
    question: "Will it?",
    slug: `paper-it-${Date.now()}`,
    eventSlug: null,
    seriesSlug: null,
    tokens: [
      { tokenId: tokenId(), outcome: a },
      { tokenId: tokenId(), outcome: b },
    ],
    negRisk: false,
    tickSize: "0.01",
    minOrderSize: 5n * ONE,
    acceptingOrders: true,
    closed: false,
    startDate: null,
    endDate: null,
    feesEnabled: false,
    feeSchedule: { rate: 70_000n, exponent: 1, takerOnly: true, rebateRate: 0n },
    secondsDelay: 0,
    ...rest,
  } as VenueMarket;
}

export interface TestAccount {
  accountId: string;
  wallet: Address;
  key: PaperKey;
}

/** A `paper` accounts row (paper_wallets.account_id references it) and its L2 key. */
export async function paperAccount(sql: Sql): Promise<TestAccount> {
  const signer = privateKeyToAccount(generatePrivateKey()).address;
  const wallet = getAddress(hex(20)) as Address;
  const [row] = await sql<{ id: string }[]>`
    insert into accounts (id, name, kind, wallet_address, wallet_type, signer_address, secrets_mask)
    values (gen_random_uuid(), ${`paper-it-${wallet.slice(2, 14)}`}, 'paper', ${wallet}, 'EOA', ${signer}, '{"privateKey":"paper","relayerApiKey":"paper"}')
    returning id`;
  const accountId = row!.id;
  return {
    accountId,
    wallet,
    key: {
      accountId,
      apiKey: crypto.randomUUID(),
      secret: Buffer.from(randomBytes(32)).toString("base64url"),
      passphrase: hex(16).slice(2),
      signer: wallet,
      wallet,
    },
  };
}

let salt = 1;

/** A raw `POST /order` item (signatures are not verified by these tests). */
export function orderItem(
  k: Pick<SimApiKey, "apiKey" | "wallet">,
  token: string,
  side: Side,
  makerAmount: bigint,
  takerAmount: bigint,
  orderType: OrderType,
) {
  return {
    owner: k.apiKey,
    orderType,
    postOnly: false,
    order: {
      salt: salt++,
      maker: k.wallet,
      signer: k.wallet,
      tokenId: token,
      makerAmount: String(makerAmount),
      takerAmount: String(takerAmount),
      side,
      expiration: "0",
      timestamp: String(Date.now()),
      signature: "0x",
      signatureType: 3,
      metadata: `0x${"00".repeat(32)}`,
      builder: `0x${"00".repeat(32)}`,
    },
  };
}

/** A limit order of `size` shares at `price`. */
export function limitItem(
  k: Pick<SimApiKey, "apiKey" | "wallet">,
  token: string,
  side: Side,
  price: string,
  size: string,
  type: OrderType = "GTC",
) {
  const shares = d(size);
  const usd = (shares * d(price)) / ONE;
  return side === "BUY" ? orderItem(k, token, side, usd, shares, type) : orderItem(k, token, side, shares, usd, type);
}

/** A market BUY spending `usd` at a worst price `price` (FAK). */
export function buyItem(k: Pick<SimApiKey, "apiKey" | "wallet">, token: string, usd: string, price: string) {
  const amount = d(usd);
  return orderItem(k, token, "BUY", amount, ((amount * ONE) / d(price) / 10n) * 10n, "FAK");
}

/** A market SELL of `size` shares at a worst price `price` (FAK). */
export function sellItem(k: Pick<SimApiKey, "apiKey" | "wallet">, token: string, size: string, price: string) {
  const shares = d(size);
  return orderItem(k, token, "SELL", shares, (shares * d(price)) / ONE, "FAK");
}

export const op = (opId = crypto.randomUUID(), requestHash = "h1") => ({ opId, requestHash });

/** Removes the rows of these wallets / markets and puts `paper_meta.epoch` back to 0 (migrations.test expects it). */
export async function cleanupPaper(
  sql: Sql,
  wallets: readonly string[],
  markets: readonly string[],
  accountIds: readonly string[],
): Promise<void> {
  const w = wallets.map((a) => a.toLowerCase());
  const m = markets.map((c) => c.toLowerCase());
  const byAddress = sql`lower(address) = any(${w})`;
  for (const t of ["paper_ledger", "paper_claims", "paper_trades", "paper_orders", "paper_positions"])
    await sql`delete from ${sql(t)} where ${byAddress}`;
  await sql`delete from paper_wallets where ${byAddress}`;
  await sql`delete from paper_resolutions where lower(condition_id) = any(${m})`;
  await sql`delete from paper_markets where lower(condition_id) = any(${m})`;
  if (accountIds.length) await sql`delete from accounts where id = any(${accountIds})`;
  await sql`update paper_meta set epoch = 0 where id = 1`;
}
