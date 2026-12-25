import { randomFillSync } from "node:crypto";
import { getAddress, keccak256, stringToHex, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { Address, OrderType, OrderWire, Side, SignatureType, SignedOrder } from "../types.js";
import { SIGNATURE_TYPE } from "../types.js";
import type { ExchangeContracts } from "../paper/domain.js";
import {
  CHAIN_ID,
  CONTRACTS,
  DEPOSIT_WALLET_DOMAIN_NAME,
  DEPOSIT_WALLET_DOMAIN_VERSION,
  EXCHANGE_DOMAIN_NAME,
  EXCHANGE_DOMAIN_VERSION,
  isV3PositionId,
  MAX_UINT256,
  ORDER_TYPE_STRING,
  ZERO_BYTES32,
} from "./constants.js";

/**
 * CLOB V2 order signing for deposit wallets (`signatureType = 3`, ERC-1271 via
 * ERC-7739 `TypedDataSign`). The hashes are computed by hand from cached type hashes and domain
 * separators (hot path); `order-signing.test.ts` checks them byte-for-byte against viem `hashTypedData`
 * and the reference client's golden vectors.
 */

const DOMAIN_TYPE_STRING = "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";
const TYPED_DATA_SIGN_TYPE_STRING =
  "TypedDataSign(Order contents,string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)" +
  ORDER_TYPE_STRING;

const strip = (h: Hex): string => h.slice(2);
const word = (v: bigint | number): string => v.toString(16).padStart(64, "0");
const addrWord = (a: Address): string => strip(a).toLowerCase().padStart(64, "0");
const hashStr = (s: string): string => strip(keccak256(stringToHex(s)));

const DOMAIN_TYPEHASH = hashStr(DOMAIN_TYPE_STRING);
const ORDER_TYPEHASH = hashStr(ORDER_TYPE_STRING);
const TYPED_DATA_SIGN_TYPEHASH = hashStr(TYPED_DATA_SIGN_TYPE_STRING);
const WALLET_NAME_HASH = hashStr(DEPOSIT_WALLET_DOMAIN_NAME);
const WALLET_VERSION_HASH = hashStr(DEPOSIT_WALLET_DOMAIN_VERSION);
/** `utf8(ORDER_TYPE_STRING) ‖ uint16be(length)` — the ERC-7739 trailer tail. */
const CONTENTS_TYPE_TRAILER =
  strip(stringToHex(ORDER_TYPE_STRING)) + ORDER_TYPE_STRING.length.toString(16).padStart(4, "0");

const domainCache = new Map<string, string>();
/** EIP-712 domain separator of an exchange (cached per address and chain). */
export function exchangeDomainSeparator(exchange: Address, chainId = CHAIN_ID): Hex {
  const key = `${chainId}:${exchange.toLowerCase()}`;
  let sep = domainCache.get(key);
  if (sep === undefined) {
    sep = strip(
      keccak256(
        `0x${DOMAIN_TYPEHASH}${hashStr(EXCHANGE_DOMAIN_NAME)}${hashStr(EXCHANGE_DOMAIN_VERSION)}${word(chainId)}${addrWord(exchange)}`,
      ),
    );
    domainCache.set(key, sep);
  }
  return `0x${sep}`;
}

/** The signed struct (CLOB V2 `Order`). Amounts are the 6-decimal integers. */
export interface OrderStruct {
  salt: number;
  maker: Address;
  signer: Address;
  tokenId: bigint;
  makerAmount: bigint;
  takerAmount: bigint;
  side: Side;
  signatureType: SignatureType;
  /** Unix ms. */
  timestamp: bigint;
  metadata: Hex;
  builder: Hex;
}

export function orderStructHash(o: OrderStruct): Hex {
  return keccak256(
    `0x${ORDER_TYPEHASH}${word(o.salt)}${addrWord(o.maker)}${addrWord(o.signer)}${word(o.tokenId)}${word(o.makerAmount)}${word(
      o.takerAmount,
    )}${word(o.side === "BUY" ? 0 : 1)}${word(o.signatureType)}${word(o.timestamp)}${strip(o.metadata)}${strip(o.builder)}`,
  );
}

/*
 * `structHash` (optional) is `orderStructHash(o)` computed once by the caller: `OrderSigner.sign` needs it three
 * times, and on a cold core every keccak counts.
 */

/** EIP-712 digest of the plain order under the exchange domain = the venue `orderID`. */
export function orderHash(o: OrderStruct, exchange: Address, chainId = CHAIN_ID, structHash = orderStructHash(o)): Hex {
  return keccak256(`0x1901${strip(exchangeDomainSeparator(exchange, chainId))}${strip(structHash)}`);
}

/** Digest the deposit wallet's owner signs: ERC-7739 `TypedDataSign` wrapping the order. */
export function typedDataSignDigest(
  o: OrderStruct,
  exchange: Address,
  chainId = CHAIN_ID,
  structHash = orderStructHash(o),
): Hex {
  const struct = keccak256(
    `0x${TYPED_DATA_SIGN_TYPEHASH}${strip(structHash)}${WALLET_NAME_HASH}${WALLET_VERSION_HASH}${word(chainId)}${addrWord(
      o.signer,
    )}${strip(ZERO_BYTES32)}`,
  );
  return keccak256(`0x1901${strip(exchangeDomainSeparator(exchange, chainId))}${strip(struct)}`);
}

/** ERC-7739 signature: `inner ‖ appDomainSeparator ‖ contentsHash ‖ contentsType ‖ uint16(len)`. */
export function wrapSignature(
  inner: Hex,
  o: OrderStruct,
  exchange: Address,
  chainId = CHAIN_ID,
  structHash = orderStructHash(o),
): Hex {
  return `${inner}${strip(exchangeDomainSeparator(exchange, chainId))}${strip(structHash)}${CONTENTS_TYPE_TRAILER}`;
}

export class OrderSigningError extends Error {
  override readonly name = "OrderSigningError";
}

const MAX_SALT = 2 ** 53 - 1;
const saltBuf = new BigUint64Array(1);
const recentSalts = new Set<number>();
/** Random 53-bit salt (fits a JSON number), never repeated within the process. */
export function newSalt(): number {
  for (;;) {
    randomFillSync(saltBuf);
    const s = Number(saltBuf[0]! & BigInt(MAX_SALT));
    if (s === 0 || recentSalts.has(s)) continue;
    if (recentSalts.size >= 1_000_000) recentSalts.clear();
    recentSalts.add(s);
    return s;
  }
}

export interface BuildOrderInput {
  tokenId: string;
  side: Side;
  makerAmount: bigint;
  takerAmount: bigint;
  negRisk: boolean;
  orderType: OrderType;
  postOnly?: boolean;
  /** Unix seconds; GTD only (0 otherwise). */
  expiration?: number;
  /** Unix ms, from the venue clock. */
  timestamp: number;
  /** Tests only. */
  salt?: number;
}

export interface OrderSignerOptions {
  /** Owner EOA key of the deposit wallet. Held only inside the viem account. */
  privateKey: Hex;
  wallet: Address;
  signatureType?: SignatureType;
  chainId?: number;
  /** Builder code (bytes32) stamped into every order (`BUILDER_CODE`); zero when omitted. */
  builder?: Hex;
  /** EIP-712 `verifyingContract`s; the live exchanges when omitted, `PAPER_CONTRACTS` for paper. */
  exchanges?: Readonly<ExchangeContracts>;
}

/**
 * Builds and signs orders for one account. Only deposit wallets (`signatureType` 3) are supported;
 * the other types are recognised and rejected.
 */
export class OrderSigner {
  readonly address: Address;
  readonly wallet: Address;
  readonly signatureType: SignatureType;
  private readonly account: PrivateKeyAccount;
  private readonly chainId: number;
  private readonly builder: Hex;
  private readonly exchanges: Readonly<ExchangeContracts>;

  constructor(opts: OrderSignerOptions) {
    const type = opts.signatureType ?? SIGNATURE_TYPE.DEPOSIT_WALLET;
    if (type !== SIGNATURE_TYPE.DEPOSIT_WALLET)
      throw new OrderSigningError(`signatureType ${type} is not supported (deposit wallets only)`);
    this.account = privateKeyToAccount(opts.privateKey);
    this.address = this.account.address;
    this.wallet = getAddress(opts.wallet);
    this.signatureType = type;
    this.chainId = opts.chainId ?? CHAIN_ID;
    const builder = opts.builder ?? ZERO_BYTES32;
    if (!/^0x[0-9a-fA-F]{64}$/.test(builder)) throw new OrderSigningError("builder must be bytes32 hex");
    this.builder = builder.toLowerCase() as Hex;
    this.exchanges = opts.exchanges ?? CONTRACTS;
  }

  exchangeFor(negRisk: boolean): Address {
    return negRisk ? this.exchanges.negRiskExchange : this.exchanges.exchange;
  }

  struct(input: BuildOrderInput): OrderStruct {
    if (!/^\d{1,78}$/.test(input.tokenId)) throw new OrderSigningError(`Invalid tokenId: ${input.tokenId}`);
    const tokenId = BigInt(input.tokenId);
    if (tokenId === 0n) throw new OrderSigningError("tokenId must be non-zero");
    // A wider value would shift the hand-packed struct and produce the hash of a different order.
    if (tokenId > MAX_UINT256) throw new OrderSigningError("tokenId does not fit uint256");
    if (isV3PositionId(tokenId)) throw new OrderSigningError("Exchange V3 position ids are not supported yet");
    if (input.makerAmount <= 0n || input.takerAmount <= 0n)
      throw new OrderSigningError("Order amounts must be positive");
    if (!Number.isSafeInteger(input.timestamp) || input.timestamp <= 0)
      throw new OrderSigningError("Invalid timestamp");
    const salt = input.salt ?? newSalt();
    if (!Number.isSafeInteger(salt) || salt < 0) throw new OrderSigningError("Invalid salt");
    return {
      salt,
      maker: this.wallet,
      signer: this.wallet,
      tokenId,
      makerAmount: input.makerAmount,
      takerAmount: input.takerAmount,
      side: input.side,
      signatureType: this.signatureType,
      timestamp: BigInt(input.timestamp),
      metadata: ZERO_BYTES32,
      builder: this.builder,
    };
  }

  async sign(input: BuildOrderInput): Promise<SignedOrder> {
    const postOnly = input.postOnly ?? false;
    if (postOnly && input.orderType !== "GTC" && input.orderType !== "GTD")
      throw new OrderSigningError("postOnly requires GTC or GTD");
    const expiration = input.orderType === "GTD" ? (input.expiration ?? 0) : 0;
    if (input.orderType === "GTD" && (!Number.isSafeInteger(expiration) || expiration <= 0))
      throw new OrderSigningError("GTD needs an expiration");
    const o = this.struct(input);
    const exchange = this.exchangeFor(input.negRisk);
    const sh = orderStructHash(o);
    const inner = await this.account.sign({ hash: typedDataSignDigest(o, exchange, this.chainId, sh) });
    const order: OrderWire = {
      builder: o.builder,
      expiration: String(expiration),
      maker: o.maker,
      makerAmount: o.makerAmount.toString(),
      metadata: o.metadata,
      salt: o.salt,
      side: o.side,
      signature: wrapSignature(inner, o, exchange, this.chainId, sh),
      signatureType: o.signatureType,
      signer: o.signer,
      takerAmount: o.takerAmount.toString(),
      timestamp: o.timestamp.toString(),
      tokenId: input.tokenId,
    };
    return {
      orderHash: orderHash(o, exchange, this.chainId, sh),
      order,
      orderType: input.orderType,
      postOnly,
      makerAmount: o.makerAmount,
      takerAmount: o.takerAmount,
    };
  }
}
