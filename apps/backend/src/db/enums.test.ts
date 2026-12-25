import * as shared from "@astra/shared";
import { describe, expect, it } from "vitest";
import * as db from "./enums.js";

describe("DB enums match @astra/shared", () => {
  it.each([
    ["PLATFORMS", db.DB_PLATFORMS],
    ["WALLET_TYPES", db.DB_WALLET_TYPES],
    ["ACCOUNT_KINDS", db.DB_ACCOUNT_KINDS],
    ["BOT_MODES", db.DB_BOT_MODES],
    ["ACCOUNT_STATUSES", db.DB_ACCOUNT_STATUSES],
    ["BOT_STATUSES", db.DB_BOT_STATUSES],
    ["STATUS_REASONS", db.DB_STATUS_REASONS],
    ["MARKET_STATUSES", db.DB_MARKET_STATUSES],
    ["POSITION_STATUSES", db.DB_POSITION_STATUSES],
    ["ORDER_SIDES", db.DB_ORDER_SIDES],
    ["ORDER_TYPES", db.DB_ORDER_TYPES],
    ["TIME_IN_FORCE", db.DB_TIME_IN_FORCE],
    ["TRADE_KINDS", db.DB_TRADE_KINDS],
    ["LEDGER_TYPES", db.DB_LEDGER_TYPES],
    ["LOG_LEVELS", db.DB_LOG_LEVELS],
    ["LOG_CATEGORIES", db.DB_LOG_CATEGORIES],
    ["BOT_LOG_EVENTS", db.DB_BOT_LOG_EVENTS],
    ["SEVERITIES", db.DB_SEVERITIES],
  ] as const)("%s", (name, values) => {
    expect([...values]).toEqual([...(shared as unknown as Record<string, readonly string[]>)[name]!]);
  });

  it("order statuses are the API ones plus the engine-internal ones", () => {
    expect(db.DB_ORDER_STATUSES.slice(0, shared.ORDER_STATUSES.length)).toEqual([...shared.ORDER_STATUSES]);
  });
});
