import { ApiError } from "@astra/shared";
import { describe, expect, it } from "vitest";
import type { Db } from "./client.js";
import { joinGroup, nameRace } from "./groups.js";

describe("nameRace", () => {
  it("maps the lower(name) unique violation, as drizzle wraps it, onto NAME_TAKEN", () => {
    const wrapped = Object.assign(new Error("Failed query"), {
      cause: { code: "23505", constraint_name: "bot_groups_name_uq" },
    });
    const mapped = nameRace(wrapped, "Core");
    expect(mapped).toBeInstanceOf(ApiError);
    expect(mapped).toMatchObject({ code: "NAME_TAKEN", message: "A group named “Core” already exists" });
    expect(nameRace({ code: "23505", constraint_name: "bot_groups_name_uq" }, "Core")).toBeInstanceOf(ApiError);
  });

  it("passes any other error through", () => {
    const other = { cause: { code: "23505", constraint_name: "bots_name_uq" } };
    expect(nameRace(other, "Core")).toBe(other);
    const check = { cause: { code: "23514", constraint_name: "bot_groups_name_ck" } };
    expect(nameRace(check, "Core")).toBe(check);
  });
});

describe("joinGroup", () => {
  const failing = (cause: { code: string }) =>
    ({ execute: () => Promise.reject(Object.assign(new Error("Failed query"), { cause })) }) as unknown as Db;

  it("a group deleted between the select and the FK check leaves the new bot in no group", async () => {
    await expect(joinGroup(failing({ code: "23503" }), "b", "g")).resolves.toBeUndefined();
  });

  it("rethrows any other error", async () => {
    await expect(joinGroup(failing({ code: "57014" }), "b", "g")).rejects.toThrow("Failed query");
  });
});
