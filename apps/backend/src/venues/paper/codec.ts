/**
 * JSON form of the paper venue's jsonb columns (`paper_markets.market`, `paper_trades.state`): bigints are tagged
 * `{"$n": "<decimal>"}` so any object round-trips (`decodeBig(JSON.parse(JSON.stringify(encodeBig(v))))` deep-equals
 * `v`); other values pass through.
 */

const TAG = "$n";

export function encodeBig(v: unknown): unknown {
  if (typeof v === "bigint") return { [TAG]: v.toString() };
  if (Array.isArray(v)) return v.map(encodeBig);
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = encodeBig(x);
    return out;
  }
  return v;
}

export function decodeBig<T = unknown>(v: unknown): T {
  return decode(v) as T;
}

function decode(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(decode);
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.length === 1 && keys[0] === TAG && typeof o[TAG] === "string") return BigInt(o[TAG]);
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = decode(o[k]);
    return out;
  }
  return v;
}
