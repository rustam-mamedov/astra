import { describe, expect, it } from "vitest";
import { CONTRACTS } from "../polymarket/constants.js";
import { PAPER_CONTRACTS, PAPER_EXCHANGE_SEED, PAPER_NEG_RISK_EXCHANGE_SEED, paperContractOf } from "./domain.js";

describe("paper EIP-712 domain", () => {
  it("verifyingContract = last 20 bytes of keccak256(seed)", () => {
    expect(PAPER_CONTRACTS.exchange).toBe(paperContractOf(PAPER_EXCHANGE_SEED));
    expect(PAPER_CONTRACTS.negRiskExchange).toBe(paperContractOf(PAPER_NEG_RISK_EXCHANGE_SEED));
  });

  it("never equals a live exchange", () => {
    const live = [CONTRACTS.exchange, CONTRACTS.negRiskExchange].map((a) => a.toLowerCase());
    expect(live).not.toContain(PAPER_CONTRACTS.exchange.toLowerCase());
    expect(live).not.toContain(PAPER_CONTRACTS.negRiskExchange.toLowerCase());
  });
});
