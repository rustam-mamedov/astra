import type { Account, Bot } from "@astra/shared";
import { expect, it } from "vitest";
import { botActionAvailability } from "./bot-availability";

const bot = {
  id: "b1",
  accountId: "a1",
  status: "running",
  archived: false,
  risk: { stopLoss: null },
  metrics: { openPositions: 1, cash: "10", totalPnl: "0", pendingRedemption: "0" },
} as Bot;
const account = (patch: Partial<Account>) => ({ id: "a1", status: "connected", ...patch }) as Account;
const stop = (accounts: Account[] | undefined) => botActionAvailability("stop", bot, accounts, false);

it("keeps Stop available while the account list is loading or failed to load", () => {
  expect(stop(undefined)).toEqual({ enabled: true });
});

it("disables exchange actions once the account is known to be missing, deleted or broken", () => {
  expect(stop([])).toEqual({ enabled: false, reason: "Account deleted" });
  expect(stop([account({ deleted: true })])).toEqual({ enabled: false, reason: "Account deleted" });
  expect(stop([account({ status: "error" })]).enabled).toBe(false);
  expect(stop([account({})])).toEqual({ enabled: true });
});
