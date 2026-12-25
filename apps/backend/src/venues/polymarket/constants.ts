import type { Address } from "../types.js";

/**
 * Polymarket network, contracts and protocol constants.
 * Source: docs.polymarket.com `/resources/contracts`, `/v2-migration`, `/trading/place-orders`;
 * CREATE2 bytecode constants: `polymarket_client` 0.11.0 (`wallets/deposit_wallet.py`).
 * Checked against the reference client on 2026-09-26.
 */

export const CHAIN_ID = 137;

export const CONTRACTS = {
  exchange: "0xE111180000d2663C0091e4f400237545B87B996B",
  negRiskExchange: "0xe2222d279d744050d28e00520010520000310F59",
  ctf: "0x4D97DCd97eC945f40cF65F87097ACe5EA0476045",
  pUSD: "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB",
  ctfCollateralAdapter: "0xAdA100Db00Ca00073811820692005400218FcE1f",
  negRiskCtfCollateralAdapter: "0xadA2005600Dec949baf300f4C6120000bDB6eAab",
  depositWalletFactory: "0x00000000000Fb5C9ADea0298D729A0CB3823Cc07",
  depositWalletBeacon: "0x7A18EDfe055488A3128f01F563e5B479D92ffc3a",
  /** Implementation behind legacy UUPS deposit wallets (created before 2026-06-29). */
  depositWalletImplementation: "0x58CA52ebe0DadfdF531Cde7062e76746de4Db1eB",
} as const satisfies Record<string, Address>;

/** Hosts other than the configurable ones (`config/env.ts`). */
export const GEOBLOCK_URL = "https://polymarket.com/api/geoblock";

/** EIP-712 order type (CLOB V2). `timestamp` is in ms; `metadata` / `builder` are zero bytes32. */
export const ORDER_TYPE_STRING =
  "Order(uint256 salt,address maker,address signer,uint256 tokenId,uint256 makerAmount,uint256 takerAmount,uint8 side,uint8 signatureType,uint256 timestamp,bytes32 metadata,bytes32 builder)";

export const EXCHANGE_DOMAIN_NAME = "Polymarket CTF Exchange";
export const EXCHANGE_DOMAIN_VERSION = "2";

export const DEPOSIT_WALLET_DOMAIN_NAME = "DepositWallet";
export const DEPOSIT_WALLET_DOMAIN_VERSION = "1";

export const CLOB_AUTH_DOMAIN_NAME = "ClobAuthDomain";
export const CLOB_AUTH_DOMAIN_VERSION = "1";
export const CLOB_AUTH_MESSAGE = "This message attests that I control the given wallet";

export const ZERO_BYTES32 = "0x0000000000000000000000000000000000000000000000000000000000000000" as const;

export const MAX_UINT256 = (1n << 256n) - 1n;

/** `POST /orders` accepts 1–15 orders. */
export const MAX_BATCH_ORDERS = 15;
/** `DELETE /orders` accepts at most 1000 ids. */
export const MAX_CANCEL_IDS = 1000;

/**
 * Position ids of the upcoming exchange V3 have zero bits 40..103; the reference client routes them to a
 * different exchange with protocol version 3. Astra does not support them yet.
 */
export function isV3PositionId(tokenId: bigint): boolean {
  return (tokenId & (((1n << 64n) - 1n) << 40n)) === 0n;
}
