import { describe, expect, it } from "vitest";
import { VenueError } from "../../venues/errors.js";
import { fmtUsd, maskSecret, relayerErrorText } from "./messages.js";

describe("fmtUsd", () => {
  it("groups thousands and rounds half to even cents", () => {
    expect(fmtUsd(1_234_567_890_000n)).toBe("$1,234,567.89");
    expect(fmtUsd(5_000n)).toBe("$0.00");
    expect(fmtUsd(15_000n)).toBe("$0.02");
    expect(fmtUsd(-1_500_000n)).toBe("−$1.50");
  });

  it("with `ceil` never shows a shortfall as zero", () => {
    expect(fmtUsd(1n, "ceil")).toBe("$0.01");
    expect(fmtUsd(10_000n, "ceil")).toBe("$0.01");
    expect(fmtUsd(10_001n, "ceil")).toBe("$0.02");
  });
});

it("maskSecret keeps the last four characters only", () => {
  expect(maskSecret(" 0xABCDEF12A3F9 ")).toBe("••••a3f9");
});

describe("relayerErrorText", () => {
  it("names a key of another signer and a rejected key; anything else keeps the relayer's message", () => {
    expect(relayerErrorText(new Error("signer mismatch"))).toBe("Relayer API key does not belong to this signer");
    expect(relayerErrorText(new VenueError("auth", "401"))).toBe("Relayer API key rejected");
    expect(relayerErrorText(new Error("nonce too low"))).toBe("Relayer transaction failed: nonce too low");
  });
});
