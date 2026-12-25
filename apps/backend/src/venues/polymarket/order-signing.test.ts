import { hashTypedData, recoverAddress, type Hex } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { golden, testKey } from "../../../test/fixtures/polymarket/golden.js";
import { CONTRACTS, ORDER_TYPE_STRING } from "./constants.js";
import {
  exchangeDomainSeparator,
  newSalt,
  orderHash,
  OrderSigner,
  OrderSigningError,
  type OrderStruct,
  typedDataSignDigest,
} from "./order-signing.js";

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

const domain = (exchange: Hex) => ({
  name: "Polymarket CTF Exchange",
  version: "2",
  chainId: 137,
  verifyingContract: exchange,
});
const message = (o: OrderStruct) => ({ ...o, salt: BigInt(o.salt), side: o.side === "BUY" ? 0 : 1 });

const viemOrderHash = (o: OrderStruct, exchange: Hex) =>
  hashTypedData({
    domain: domain(exchange),
    types: { Order: ORDER_FIELDS },
    primaryType: "Order",
    message: message(o),
  });

const viemTypedDataSign = (o: OrderStruct, exchange: Hex) =>
  hashTypedData({
    domain: domain(exchange),
    types: {
      Order: ORDER_FIELDS,
      TypedDataSign: [
        { name: "contents", type: "Order" },
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
        { name: "salt", type: "bytes32" },
      ],
    },
    primaryType: "TypedDataSign",
    message: {
      contents: message(o),
      name: "DepositWallet",
      version: "1",
      chainId: 137n,
      verifyingContract: o.signer,
      salt: "0x0000000000000000000000000000000000000000000000000000000000000000",
    },
  });

describe("order signing — golden vectors", () => {
  it.each(golden().orders.map((o, i) => ({ ...o, i })))("order $i ($side, negRisk=$negRisk)", async (g) => {
    const signer = new OrderSigner({ privateKey: testKey(g.signerSeed), wallet: g.wallet });
    expect(signer.address).toBe(privateKeyToAddress(testKey(g.signerSeed)));
    expect(signer.exchangeFor(g.negRisk)).toBe(g.exchange);
    const input = {
      tokenId: g.tokenId,
      side: g.side,
      makerAmount: BigInt(g.makerAmount),
      takerAmount: BigInt(g.takerAmount),
      negRisk: g.negRisk,
      orderType: "GTC" as const,
      timestamp: Number(g.timestamp),
      salt: g.salt,
    };
    const struct = signer.struct(input);
    expect(typedDataSignDigest(struct, g.exchange)).toBe(g.typedDataSignDigest);
    expect(orderHash(struct, g.exchange)).toBe(g.orderHash);
    // Hand-rolled hashing = viem's EIP-712 implementation.
    expect(viemOrderHash(struct, g.exchange)).toBe(g.orderHash);
    expect(viemTypedDataSign(struct, g.exchange)).toBe(g.typedDataSignDigest);

    const signed = await signer.sign(input);
    expect(signed.orderHash).toBe(g.orderHash);
    expect(signed.order.signature).toBe(g.signature);
    expect(signed.order.signature.startsWith(g.innerSignature)).toBe(true);
    expect(await recoverAddress({ hash: g.typedDataSignDigest, signature: g.innerSignature })).toBe(signer.address);
    expect(Object.keys(signed.order)).toEqual([
      "builder",
      "expiration",
      "maker",
      "makerAmount",
      "metadata",
      "salt",
      "side",
      "signature",
      "signatureType",
      "signer",
      "takerAmount",
      "timestamp",
      "tokenId",
    ]);
    expect(signed.order).toMatchObject({
      expiration: "0",
      maker: g.wallet,
      signer: g.wallet,
      signatureType: 3,
      makerAmount: g.makerAmount,
      takerAmount: g.takerAmount,
      timestamp: g.timestamp,
      tokenId: g.tokenId,
      salt: g.salt,
    });
  });

  it("ERC-7739 trailer carries the domain separator, contents hash and type string", async () => {
    const g = golden().orders[0]!;
    const sig = g.signature.slice(2);
    const tail = sig.slice(130);
    expect(`0x${tail.slice(0, 64)}`).toBe(exchangeDomainSeparator(g.exchange));
    expect(Buffer.from(tail.slice(128, -4), "hex").toString("utf8")).toBe(ORDER_TYPE_STRING);
    expect(parseInt(tail.slice(-4), 16)).toBe(ORDER_TYPE_STRING.length);
  });
});

describe("order signing — random orders match viem", () => {
  it("hand-rolled hashes equal hashTypedData for 200 random orders", () => {
    const wallet = golden().wallets[0]!.beacon;
    for (let i = 0; i < 200; i++) {
      const rnd = (bits: number) => {
        let v = 0n;
        for (let b = 0; b < bits; b += 32) v = (v << 32n) | BigInt(Math.floor(Math.random() * 2 ** 32));
        return v & ((1n << BigInt(bits)) - 1n);
      };
      const o: OrderStruct = {
        salt: newSalt(),
        maker: wallet,
        signer: wallet,
        tokenId: rnd(256),
        makerAmount: rnd(64),
        takerAmount: rnd(64),
        side: i % 2 ? "BUY" : "SELL",
        signatureType: 3,
        timestamp: BigInt(Date.now() + i),
        metadata: "0x0000000000000000000000000000000000000000000000000000000000000000",
        builder: "0x0000000000000000000000000000000000000000000000000000000000000000",
      };
      const ex = i % 3 ? CONTRACTS.exchange : CONTRACTS.negRiskExchange;
      expect(orderHash(o, ex)).toBe(viemOrderHash(o, ex));
      expect(typedDataSignDigest(o, ex)).toBe(viemTypedDataSign(o, ex));
    }
  });
});

describe("OrderSigner validation", () => {
  const g = golden().orders[0]!;
  const signer = new OrderSigner({ privateKey: testKey(g.signerSeed), wallet: g.wallet });
  const base = {
    tokenId: g.tokenId,
    side: "BUY" as const,
    makerAmount: 1_000_000n,
    takerAmount: 2_000_000n,
    negRisk: false,
    orderType: "GTC" as const,
    timestamp: Date.now(),
  };

  it("rejects other signature types", () => {
    expect(() => new OrderSigner({ privateKey: testKey(g.signerSeed), wallet: g.wallet, signatureType: 0 })).toThrow(
      OrderSigningError,
    );
    expect(() => new OrderSigner({ privateKey: testKey(g.signerSeed), wallet: g.wallet, signatureType: 2 })).toThrow(
      OrderSigningError,
    );
  });

  it("rejects exchange V3 position ids, bad token ids and non-positive amounts", () => {
    expect(() => signer.struct({ ...base, tokenId: ((1n << 200n) | 5n).toString() })).toThrow(/V3/);
    expect(() => signer.struct({ ...base, tokenId: "0x12" })).toThrow(/tokenId/);
    expect(() => signer.struct({ ...base, tokenId: "0" })).toThrow(/tokenId/);
    expect(() => signer.struct({ ...base, tokenId: (1n << 256n).toString() })).toThrow(/uint256/);
    expect(() => signer.struct({ ...base, makerAmount: 0n })).toThrow(/positive/);
  });

  it("postOnly only for GTC/GTD; GTD needs an expiration; expiration is 0 otherwise", async () => {
    await expect(signer.sign({ ...base, orderType: "FOK", postOnly: true })).rejects.toThrow(/postOnly/);
    await expect(signer.sign({ ...base, orderType: "GTD" })).rejects.toThrow(/expiration/);
    const gtd = await signer.sign({ ...base, orderType: "GTD", expiration: 1_900_000_000, postOnly: true });
    expect(gtd.order.expiration).toBe("1900000000");
    expect(gtd.postOnly).toBe(true);
    const gtc = await signer.sign({ ...base, expiration: 1_900_000_000 });
    expect(gtc.order.expiration).toBe("0");
  });

  it("salts are 53-bit and unique", () => {
    const seen = new Set<number>();
    for (let i = 0; i < 10_000; i++) {
      const s = newSalt();
      expect(Number.isSafeInteger(s) && s > 0).toBe(true);
      seen.add(s);
    }
    expect(seen.size).toBe(10_000);
  });
});
