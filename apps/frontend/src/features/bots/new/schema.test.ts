import type { Account, Bot } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { applyBotFilters, parseModeFilter, type BotFilters } from "../list/filters";
import {
  buildAccountOptions,
  buildWizardSchema,
  cloneValues,
  createBotVars,
  DEFAULT_RISK,
  fundingAccounts,
  toCreateInput,
  type WizardContext,
  type WizardValues,
} from "./schema";

/* The account kind decides the mode; promoting a paper bot records `promotedFrom`. */

const account = (id: string, kind: "live" | "paper", status: Account["status"] = "connected") =>
  ({ id, name: id, kind, status, unallocated: "500", deleted: false }) as Account;

const bot = (over: Partial<Bot> = {}) =>
  ({
    id: "pb",
    name: "Paper scalper",
    mode: "paper",
    accountId: "p1",
    strategyId: "s",
    strategyVersion: 1,
    marketIds: [],
    params: {},
    risk: DEFAULT_RISK,
    archived: false,
    status: "running",
    ...over,
  }) as Bot;

function ctx(accounts: Account[], paperEnabled = true): WizardContext {
  return {
    strategies: new Map(),
    accounts: new Map(buildAccountOptions(accounts, [], paperEnabled).map((o) => [o.account.id, o])),
    takenNames: new Set(["paper scalper"]),
    minOrderByMarket: new Map(),
    takerDelayByMarket: new Map(),
    paperEnabled,
  };
}

describe("funding accounts", () => {
  const accounts = [account("l1", "live"), account("l2", "live", "error"), account("p1", "paper")];

  it("returns connected accounts of the mode", () => {
    expect(fundingAccounts(ctx(accounts), "live").map((o) => o.account.id)).toEqual(["l1"]);
    expect(fundingAccounts(ctx(accounts), "paper").map((o) => o.account.id)).toEqual(["p1"]);
  });

  it("disables paper accounts while paper trading is off", () => {
    const c = ctx(accounts, false);
    expect(fundingAccounts(c, "paper")).toEqual([]);
    expect(c.accounts.get("p1")?.disabledReason).toBe("Paper trading is turned off");
  });
});

describe("clone / promote", () => {
  const c = ctx([account("l1", "live"), account("p1", "paper")]);

  it("keeps the paper account when cloning a paper bot", () => {
    const v = cloneValues(bot(), undefined, c);
    expect(v.mode).toBe("paper");
    expect(v.accountId).toBe("p1");
    expect(v.promotedFrom).toBeUndefined();
    expect(v.name).toBe("Paper scalper (copy)");
  });

  it("promoting to live clears the paper account and records the source", () => {
    const v = cloneValues(bot(), undefined, c, "live");
    expect(v.mode).toBe("live");
    expect(v.accountId).toBe("");
    expect(v.promotedFrom).toBe("pb");
    expect(toCreateInput({ ...v, accountId: "l1", initialBudget: " 50 " })).toMatchObject({
      accountId: "l1",
      initialBudget: "50",
      promotedFrom: "pb",
    });
  });

  it("a live clone has no promotedFrom", () => {
    const v = cloneValues(bot({ mode: "live", accountId: "l1" }), undefined, c);
    expect(v.accountId).toBe("l1");
    expect("promotedFrom" in toCreateInput(v)).toBe(false);
  });
});

describe("account kind must match the mode", () => {
  const c = ctx([account("l1", "live"), account("p1", "paper")]);
  const values = (over: Partial<WizardValues>): WizardValues => ({
    strategyId: "",
    marketIds: ["m"],
    params: {},
    name: "New bot",
    mode: "live",
    accountId: "l1",
    initialBudget: "10",
    risk: DEFAULT_RISK,
    ...over,
  });
  const accountIssues = (v: WizardValues) =>
    (buildWizardSchema("", c).safeParse(v).error?.issues ?? [])
      .filter((i) => i.path.join(".") === "accountId")
      .map((i) => i.message);

  it("rejects a paper account for a live bot and vice versa", () => {
    expect(accountIssues(values({ mode: "live", accountId: "p1" }))).toEqual([
      "Pick a Polymarket account for a live bot",
    ]);
    expect(accountIssues(values({ mode: "paper", accountId: "l1" }))).toEqual(["Pick a paper account for a paper bot"]);
  });

  it("accepts a matching account", () => {
    expect(accountIssues(values({ mode: "live", accountId: "l1" }))).toEqual([]);
    expect(accountIssues(values({ mode: "paper", accountId: "p1" }))).toEqual([]);
  });
});

describe("bots list mode filter", () => {
  const filters = (mode: BotFilters["mode"]): BotFilters => ({
    status: "",
    strategy: "",
    account: "",
    q: "",
    archived: false,
    mode,
  });
  const bots = [bot({ id: "p" }), bot({ id: "l", mode: "live", accountId: "l1" })];

  it("parses ?mode= strictly", () => {
    expect(parseModeFilter("paper")).toBe("paper");
    expect(parseModeFilter("live")).toBe("live");
    expect(parseModeFilter("all")).toBe("");
    expect(parseModeFilter(null)).toBe("");
  });

  it("filters by mode unless skipped", () => {
    expect(applyBotFilters(bots, filters("paper")).map((b) => b.id)).toEqual(["p"]);
    expect(applyBotFilters(bots, filters("live")).map((b) => b.id)).toEqual(["l"]);
    expect(applyBotFilters(bots, filters("")).map((b) => b.id)).toEqual(["p", "l"]);
    expect(applyBotFilters(bots, filters("paper"), { skip: "mode" }).map((b) => b.id)).toEqual(["p", "l"]);
  });
});

describe("bot group", () => {
  const values: WizardValues = {
    strategyId: "",
    marketIds: ["m"],
    params: {},
    name: "New bot",
    mode: "live",
    accountId: "l1",
    initialBudget: "10",
    risk: DEFAULT_RISK,
    groupId: "core",
  };
  const base = ctx([account("l1", "live")]);
  const groupIssues = (c: WizardContext, v: WizardValues) =>
    (buildWizardSchema("", c).safeParse(v).error?.issues ?? [])
      .filter((i) => i.path.join(".") === "groupId")
      .map((i) => i.message);

  it("keeps the group out of the create input — it is an option of the call", () => {
    expect("groupId" in toCreateInput(values)).toBe(false);
  });

  it("sends the group on the direct path and through the start confirmation", () => {
    // Direct: create only, or create & start without a confirmation.
    expect(createBotVars(values, false)).toEqual({ input: toCreateInput(values), start: false, groupId: "core" });
    // Confirmed start (promoted bot, or kill switch on).
    expect(createBotVars(values, true)).toEqual({ input: toCreateInput(values), start: true, groupId: "core" });
    expect(createBotVars(values, true, true)).toEqual({
      input: toCreateInput(values),
      start: true,
      groupId: "core",
      confirmKillSwitch: true,
    });
    // No group: no key at all.
    expect("groupId" in createBotVars({ ...values, groupId: "" }, true)).toBe(false);
    expect("groupId" in createBotVars({ ...values, groupId: undefined }, false)).toBe(false);
  });

  it("rejects a group deleted meanwhile", () => {
    const groups = new Map([["exp", { id: "exp", name: "Experiments", botIds: [], createdAt: "" }]]);
    expect(groupIssues({ ...base, groups }, values)).toEqual(["Group no longer exists — pick another one"]);
    expect(groupIssues({ ...base, groups }, { ...values, groupId: "exp" })).toEqual([]);
    expect(groupIssues({ ...base, groups }, { ...values, groupId: undefined })).toEqual([]);
  });

  it("does not check the group while groups are unknown", () => {
    expect(groupIssues(base, values)).toEqual([]);
  });
});
