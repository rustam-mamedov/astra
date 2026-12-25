import { ONE } from "@astra/shared";
import {
  concat,
  domainSeparator,
  hashStruct,
  hashTypedData,
  numberToHex,
  stringToHex,
  type TypedDataDomain,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createDb, type DbHandle } from "../../src/db/client.js";
import { L2Signer } from "../../src/venues/polymarket/auth.js";
import { ClobClient } from "../../src/venues/polymarket/clob.js";
import { CONTRACTS, ORDER_TYPE_STRING } from "../../src/venues/polymarket/constants.js";
import { PAPER_CONTRACTS } from "../../src/venues/paper/domain.js";
import { WorkerPaperVenue } from "../../src/venues/paper/host.js";
import type { PaperKey } from "../../src/venues/paper/types.js";
import { HttpTransport, ServerClock } from "../../src/venues/transport.js";
import type { Address, Hex, SignedOrder, VenueMarket } from "../../src/venues/types.js";
import { TestWsServer } from "../../src/venues/ws/test-server.js";
import { silentLog } from "./helpers.js";
import { cleanupPaper, d, freshMarket, op, paperAccount, type TestAccount } from "./paper-venue-kit.js";

/**
 * The paper worker verifies order signatures (the default) under the paper EIP-712 domain. An order
 * signed with viem directly for `PAPER_CONTRACTS.exchange` is accepted (orderID = its EIP-712 hash); the same order
 * signed for the live exchange is rejected with the live venue's bad-signature text.
 */

let h: DbHandle;
let md: TestWsServer;
let venue: WorkerPaperVenue;
let a: TestAccount;
let key: PaperKey;
let m: VenueMarket;
let clob: ClobClient;
let transport: HttpTransport;
let auth: L2Signer;
const eoa = privateKeyToAccount(generatePrivateKey());
let acceptedId = "";

const ORDER_FIELDS = [
  { name: "salt", type: "uint256" },
  { name: "maker", type: "address" },
  { name: "signer", type: "address" },
  { name: "tokenId", type: "uint256" },
  { name: "makerAmount", type: "uint256" },
  { name: "takerAmount", type: "uint256" },
  { name: "side", type: "uint8" },
  { name: "signatureType", type: "uint8" },
  { name: "timestamp", type: "uint256" },
  { name: "metadata", type: "bytes32" },
  { name: "builder", type: "bytes32" },
] as const;
const ORDER_TYPES = { Order: ORDER_FIELDS } as const;
const SIGN_TYPES = {
  TypedDataSign: [
    { name: "contents", type: "Order" },
    { name: "name", type: "string" },
    { name: "version", type: "string" },
    { name: "chainId", type: "uint256" },
    { name: "verifyingContract", type: "address" },
    { name: "salt", type: "bytes32" },
  ],
  Order: ORDER_FIELDS,
} as const;
const ZERO = `0x${"00".repeat(32)}` as Hex;

/** A GTC BUY of `size` @ `price`, signed by the deposit wallet's owner EOA (ERC-7739) for `exchange`. */
async function signOrder(exchange: Address, price: string, size: string, salt: number): Promise<SignedOrder> {
  const shares = d(size);
  const makerAmount = (shares * d(price)) / ONE;
  const message = {
    salt: BigInt(salt),
    maker: a.wallet,
    signer: a.wallet,
    tokenId: BigInt(m.tokens[0]!.tokenId),
    makerAmount,
    takerAmount: shares,
    side: 0,
    signatureType: 3,
    timestamp: BigInt(Date.now()),
    metadata: ZERO,
    builder: ZERO,
  } as const;
  const domain: TypedDataDomain = {
    name: "Polymarket CTF Exchange",
    version: "2",
    chainId: 137,
    verifyingContract: exchange,
  };
  const inner = await eoa.signTypedData({
    domain,
    types: SIGN_TYPES,
    primaryType: "TypedDataSign",
    message: {
      contents: message,
      name: "DepositWallet",
      version: "1",
      chainId: 137n,
      verifyingContract: a.wallet,
      salt: ZERO,
    },
  });
  const signature = concat([
    inner,
    domainSeparator({ domain }),
    hashStruct({ data: message, primaryType: "Order", types: ORDER_TYPES }),
    stringToHex(ORDER_TYPE_STRING),
    numberToHex(ORDER_TYPE_STRING.length, { size: 2 }),
  ]);
  return {
    orderHash: hashTypedData({ domain, types: ORDER_TYPES, primaryType: "Order", message }),
    order: {
      builder: ZERO,
      expiration: "0",
      maker: a.wallet,
      makerAmount: makerAmount.toString(),
      metadata: ZERO,
      salt,
      side: "BUY",
      signature,
      signatureType: 3,
      signer: a.wallet,
      takerAmount: shares.toString(),
      timestamp: message.timestamp.toString(),
      tokenId: m.tokens[0]!.tokenId,
    },
    orderType: "GTC",
    postOnly: false,
    makerAmount,
    takerAmount: shares,
  };
}

beforeAll(async () => {
  h = createDb({ DATABASE_URL: inject("databaseUrl"), DATABASE_POOL_MAX: 2 });
  a = await paperAccount(h.sql);
  key = { ...a.key, signer: eoa.address };
  m = freshMarket();
  md = await TestWsServer.start();
  md.onMessage = (conn, text) => {
    let ids: string[];
    try {
      ids = (JSON.parse(text) as { assets_ids?: string[] }).assets_ids ?? [];
    } catch {
      return true; // PING
    }
    if (ids.length) {
      conn.send(
        ids.map((id) => ({
          event_type: "book",
          market: m.conditionId,
          asset_id: id,
          timestamp: String(Date.now()),
          hash: "h",
          bids: [{ price: "0.48", size: "100" }],
          asks: [{ price: "0.52", size: "100" }],
          tick_size: "0.01",
        })),
      );
    }
    return true;
  };
  // Signatures are verified: `verifySignatures` is left at its default.
  venue = new WorkerPaperVenue({
    databaseUrl: inject("databaseUrl"),
    host: "127.0.0.1",
    port: 0,
    latency: "off",
    marketWsUrl: md.url,
    rateLimits: false,
    confirmMs: 1_000_000,
    log: silentLog,
    backoffMs: { min: 50, max: 400 },
  });
  await venue.start();
  expect(await venue.ready(10_000)).toBe(true);
  await venue.createWallet(op(), { accountId: a.accountId, wallet: a.wallet, initialCash: 100n * ONE });
  await venue.registerKey(key);
  venue.retain([{ market: m, takerDelay: null }]);
  transport = new HttpTransport({ origin: venue.origin!.clobUrl, service: "clob" });
  clob = new ClobClient({ transport, clock: new ServerClock() });
  auth = new L2Signer(eoa.address, key);
}, 60_000);

afterAll(async () => {
  await venue?.stop();
  await transport?.close();
  await md?.close();
  await cleanupPaper(h.sql, a ? [a.wallet] : [], m ? [m.conditionId] : [], a ? [a.accountId] : []);
  await h.close();
});

describe("paper venue: order signatures", () => {
  it("accepts an order signed for the paper exchange; its orderID is the paper-domain EIP-712 hash", async () => {
    const signed = await signOrder(PAPER_CONTRACTS.exchange, "0.30", "10", 101);
    const [r] = await clob.postOrders(auth, [signed]);
    expect(r).toMatchObject({ ok: true, status: "live", errorMsg: "" });
    expect(r!.orderId?.toLowerCase()).toBe(signed.orderHash.toLowerCase());
    acceptedId = signed.orderHash.toLowerCase();
  });

  it("rejects the same order signed for the live exchange with the live venue's bad-signature text", async () => {
    const signed = await signOrder(CONTRACTS.exchange as Address, "0.30", "10", 102);
    const [r] = await clob.postOrders(auth, [signed]);
    expect(r).toMatchObject({ ok: false, errorMsg: "invalid signature" });
    // Only the paper-signed order of the first test is stored.
    const rows = await h.sql<{ id: string }[]>`select id from paper_orders where address = ${a.wallet}`;
    expect(rows.map((x) => x.id)).toEqual([acceptedId]);
  });
});
