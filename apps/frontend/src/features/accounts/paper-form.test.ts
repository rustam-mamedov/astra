import { describe, expect, it } from "vitest";
import { createPaperSchema, paperAmountSchema, withdrawLimit } from "./paper-form";

/* Paper forms: the client reports the same range text as the API (`paperAmountError`). */

const message = (r: { success: boolean; error?: { issues: { message: string }[] } }) => r.error?.issues[0]?.message;

describe("paper amount", () => {
  const transfer = paperAmountSchema("transfer");

  it("requires a positive amount with at most 6 decimals", () => {
    expect(message(transfer.safeParse(""))).toBe("Enter an amount");
    expect(message(transfer.safeParse("  "))).toBe("Enter an amount");
    expect(message(transfer.safeParse("0"))).toBe("Enter an amount greater than $0");
    expect(message(transfer.safeParse("abc"))).toBe("Enter an amount with at most 6 decimals");
    expect(message(transfer.safeParse("1.1234567"))).toBe("Enter an amount with at most 6 decimals");
  });

  it("checks the shared range and normalises to Dec", () => {
    expect(message(transfer.safeParse("10000000.01"))).toMatch(/^Amount must be between \$0\.01 and \$10,000,000$/);
    expect(transfer.parse(" 25.5 ")).toBe("25.5");
  });

  it("checks the starting balance range", () => {
    const initial = paperAmountSchema("initial");
    expect(message(initial.safeParse("0.5"))).toBe("Starting balance must be between $1 and $10,000,000");
    expect(initial.safeParse("1").success).toBe(true);
    expect(initial.safeParse("10000000").success).toBe(true);
  });

  it("caps a withdrawal at unallocated cash", () => {
    const withdraw = paperAmountSchema("transfer", withdrawLimit("40"));
    expect(withdraw.safeParse("40").success).toBe(true);
    expect(message(withdraw.safeParse("40.01"))).toBe("Max $40.00 — only unallocated funds can be withdrawn");
    expect(message(paperAmountSchema("transfer", withdrawLimit("0")).safeParse("1"))).toBe("No unallocated funds");
  });
});

describe("create paper account", () => {
  it("validates the name and the starting balance", () => {
    expect(createPaperSchema.parse({ name: " Sandbox ", initialBalance: "10000" })).toEqual({
      name: "Sandbox",
      initialBalance: "10000",
    });
    expect(message(createPaperSchema.safeParse({ name: "", initialBalance: "10000" }))).toBe("Enter a name");
    expect(message(createPaperSchema.safeParse({ name: "x".repeat(41), initialBalance: "10000" }))).toBe(
      "Use at most 40 characters",
    );
  });
});
