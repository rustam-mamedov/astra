import {
  DEC_RE,
  fromDec,
  paperAmountError,
  PAPER_INITIAL_DEFAULT,
  toDec,
  tryParseDec,
  type Dec,
  type PaperLedgerKind,
} from "@astra/shared";
import { z } from "zod";
import { formatMoney } from "@/lib/format";

/* Paper account forms: create (name + starting balance) and virtual deposit / withdraw. */

export const PAPER_LEDGER_LABELS: Record<PaperLedgerKind, string> = {
  init: "Starting balance",
  deposit: "Deposit",
  withdraw: "Withdrawal",
  redeem: "Redemption",
};

/**
 * Raw amount text → `Dec`. The shared range check (`paperAmountError`) runs first so the form and the API
 * report the same text; `limit` (withdraw ≤ unallocated) is checked after it.
 */
export function paperAmountSchema(what: "initial" | "transfer", limit?: { max: Dec; message: string }) {
  return z
    .string()
    .trim()
    .min(1, "Enter an amount")
    .regex(DEC_RE, "Enter an amount with at most 6 decimals")
    .superRefine((v, c) => {
      const parsed = tryParseDec(v);
      if (parsed === null) return;
      if (parsed <= 0n) {
        c.addIssue({ code: "custom", message: "Enter an amount greater than $0" });
        return;
      }
      const range = paperAmountError(v, what);
      if (range) {
        c.addIssue({ code: "custom", message: range });
        return;
      }
      if (limit && parsed > fromDec(limit.max)) c.addIssue({ code: "custom", message: limit.message });
    })
    .transform((v): Dec => toDec(fromDec(v)));
}

/** Withdraw moves only unallocated virtual cash (cash held by bots stays with them). */
export function withdrawLimit(unallocated: Dec): { max: Dec; message: string } {
  return {
    max: unallocated,
    message:
      fromDec(unallocated) > 0n
        ? `Max ${formatMoney(unallocated)} — only unallocated funds can be withdrawn`
        : "No unallocated funds",
  };
}

export const createPaperSchema = z.object({
  name: z.string().trim().min(1, "Enter a name").max(40, "Use at most 40 characters"),
  initialBalance: paperAmountSchema("initial"),
});

export const createPaperDefaults = { name: "", initialBalance: PAPER_INITIAL_DEFAULT };
