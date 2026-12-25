import { DEFAULT_SCOPE, PAGE_LIMIT_MAX, PERIODS, ScopeSchema } from "@astra/shared";
import { z } from "zod";

/** Query-string helpers: arrays are comma-joined (`ids=a,b`, shared `buildPath`), booleans are `true|false`. */
export const csv = <T extends z.ZodType<string, string>>(item: T, max = 500) =>
  z
    .string()
    .transform((v) =>
      v
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean),
    )
    .pipe(z.array(item).max(max));

export const flag = z.enum(["true", "false"]).transform((v) => v === "true");
export const period = z.enum(PERIODS);
export const limit = z.coerce.number().int().min(1).max(PAGE_LIMIT_MAX);
export const cursor = z.string().min(1).max(512);
export const id = z.string().min(1).max(128);
export const name = z.string().trim().min(1).max(64);
/** The bots an aggregate covers, `live` (the default) or `paper`; anything else is a 400. */
export const scope = ScopeSchema.default(DEFAULT_SCOPE);
