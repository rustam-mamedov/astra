import { getAddress, keccak256, stringToHex } from "viem";
import type { Address } from "../types.js";

/**
 * EIP-712 domain of paper orders (DEC-047). Paper orders are signed and hashed exactly like CLOB V2 orders but
 * under their own `verifyingContract`: the last 20 bytes of `keccak256("astra/paper-exchange")` /
 * `keccak256("astra/paper-neg-risk-exchange")` — addresses without code on Polygon, so a paper signature is never
 * valid on the live exchange and a live one never on the paper venue.
 */

/** The two exchanges an order can be signed for (`OrderSigner.exchangeFor`). */
export interface ExchangeContracts {
  exchange: Address;
  negRiskExchange: Address;
}

export const PAPER_EXCHANGE_SEED = "astra/paper-exchange";
export const PAPER_NEG_RISK_EXCHANGE_SEED = "astra/paper-neg-risk-exchange";

/** `address(uint160(uint256(keccak256(seed))))`. */
export function paperContractOf(seed: string): Address {
  return getAddress(`0x${keccak256(stringToHex(seed)).slice(-40)}`);
}

export const PAPER_CONTRACTS: Readonly<ExchangeContracts> = Object.freeze({
  exchange: "0x3b9E3E7043DfEbd90588867608D266637BeB8729",
  negRiskExchange: "0xC5e5742e7450eb358557d2b0375CfD8F9b717A83",
});
