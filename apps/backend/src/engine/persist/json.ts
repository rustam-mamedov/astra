/**
 * Lossless JSON for persist records in local files (`deadletter.ndjson`): `bigint` → `{"$bigint":"…"}`,
 * `Date` → `{"$date":"<ISO>"}`. `replay.ts` decodes the lines with `decodeJson` and applies them again.
 */

export function encodeJson(value: unknown): string {
  return JSON.stringify(value, function (this: Record<string, unknown>, key, v: unknown) {
    // `Date#toJSON` runs before the replacer: read the raw value from the holder.
    const raw = key === "" ? value : this[key];
    if (typeof raw === "bigint") return { $bigint: raw.toString() };
    if (raw instanceof Date) return { $date: Number.isNaN(raw.getTime()) ? null : raw.toISOString() };
    return v;
  });
}

export function decodeJson(text: string): unknown {
  return JSON.parse(text, (_key, v: unknown) => {
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      const keys = Object.keys(o);
      if (keys.length === 1 && typeof o.$bigint === "string") return BigInt(o.$bigint);
      if (keys.length === 1 && "$date" in o) return new Date(typeof o.$date === "string" ? o.$date : Number.NaN);
    }
    return v;
  });
}
