import type { PipeTransform } from "@nestjs/common";
import type { z } from "zod";
import { ApiError } from "../../common/errors.js";

/**
 * Validation pipe: zod schema → `400 VALIDATION` with `details.issues` (`path` + `message`). A NUL character is
 * refused in any string of the input: Postgres can store it neither in `text` nor in `jsonb`.
 */
export class ZodPipe<S extends z.ZodType> implements PipeTransform<unknown, z.output<S>> {
  constructor(private readonly schema: S) {}

  transform(value: unknown): z.output<S> {
    const res = this.schema.safeParse(value ?? {});
    if (res.success) {
      if (hasNul(res.data)) throw new ApiError("VALIDATION", "Text must not contain NUL characters");
      return res.data;
    }
    const issues = res.error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message }));
    const first = issues[0];
    throw new ApiError(
      "VALIDATION",
      first ? `${first.path ? `${first.path}: ` : ""}${first.message}` : "Invalid request",
      {
        issues,
      },
    );
  }
}

function hasNul(v: unknown): boolean {
  if (typeof v === "string") return v.includes("\0");
  if (typeof v !== "object" || v === null) return false;
  return Object.entries(v).some(([k, x]) => k.includes("\0") || hasNul(x));
}

export const zod = <S extends z.ZodType>(schema: S) => new ZodPipe(schema);
