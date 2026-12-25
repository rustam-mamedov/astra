/**
 * Probe results: one JSON document per probe, written to `--out`. Everything that leaves a probe — result, raw
 * answers, log lines — goes through `Scrubber`, which drops secret-bearing keys and replaces every registered
 * secret value.
 */

export type ProbeStatus = "PASS" | "FINDING" | "BLOCKED" | "FAIL";

export const PROBE_NAMES = [
  "latency",
  "P1",
  "P2",
  "P3",
  "P4",
  "P5",
  "P6",
  "P7",
  "P8",
  "P9",
  "smoke",
  "reconcile",
] as const;
export type ProbeName = (typeof PROBE_NAMES)[number];

export interface ProbeResult {
  probe: ProbeName;
  status: ProbeStatus;
  /** ISO 8601. */
  startedAt: string;
  finishedAt: string;
  conclusion: string;
  observations: Record<string, unknown>;
  /** Venue answers as received (scrubbed). */
  raw: unknown[];
}

/** Keys whose values are never written (case-insensitive, `-` / `_` ignored). */
const SECRET_KEYS = new Set(
  [
    "secret",
    "passphrase",
    "privatekey",
    "private_key",
    "signature",
    "poly_signature",
    "poly_passphrase",
    "relayer_api_key",
    "relayerapikey",
    "apisecret",
    "authorization",
    "cookie",
    "ip",
  ].map((k) => k.replace(/[-_]/g, "")),
);

export const REDACTED = "<redacted>";

/** Recursively removes secrets; also turns bigints into decimal strings so the result is JSON-safe. */
export class Scrubber {
  private readonly values = new Set<string>();
  /** Hex secrets (lower case, no `0x`): matched in any letter case. */
  private readonly hex = new Set<string>();

  /** Registers a secret value: every occurrence inside any string is replaced (hex ones in any case). */
  add(...values: (string | null | undefined)[]): void {
    for (const v of values) {
      if (!v || v.length < 6) continue;
      const body = v.replace(/^0x/i, "");
      if (/^[0-9a-fA-F]{6,}$/.test(body)) this.hex.add(body.toLowerCase());
      else this.values.add(v);
    }
  }

  text(s: string): string {
    let out = s;
    for (const v of this.values) if (out.includes(v)) out = out.split(v).join(REDACTED);
    for (const h of this.hex) if (out.toLowerCase().includes(h)) out = out.replace(new RegExp(h, "gi"), REDACTED);
    return out;
  }

  value(v: unknown, depth = 0): unknown {
    if (depth > 40) return "<too deep>";
    if (typeof v === "string") return this.text(v);
    if (typeof v === "bigint") return v.toString();
    if (v === null || typeof v !== "object") return typeof v === "function" || typeof v === "symbol" ? undefined : v;
    if (v instanceof Error) return { name: v.name, message: this.text(v.message) };
    if (Array.isArray(v)) return v.map((x) => this.value(x, depth + 1));
    if (v instanceof Map) return this.value(Object.fromEntries(v), depth + 1);
    if (v instanceof Set) return this.value([...v], depth + 1);
    const src = typeof (v as { toJSON?: unknown }).toJSON === "function" ? (v as { toJSON(): unknown }).toJSON() : v;
    if (src !== v) return this.value(src, depth + 1);
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (SECRET_KEYS.has(k.toLowerCase().replace(/[-_]/g, ""))) {
        out[k] = REDACTED;
        continue;
      }
      const y = this.value(x, depth + 1);
      if (y !== undefined) out[k] = y;
    }
    return out;
  }

  result(r: ProbeResult): ProbeResult {
    return this.value(r) as ProbeResult;
  }
}

/** Nearest-rank percentile of latency samples (ms). Not money: plain numbers are fine here. */
export function percentile(samples: readonly number[], p: number): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1]!;
}

export interface LatencyStats {
  n: number;
  p50: number | null;
  p99: number | null;
  min: number | null;
  max: number | null;
}

export function stats(samples: readonly number[]): LatencyStats {
  const r = (x: number | null) => (x === null ? null : Number(x.toFixed(2)));
  return {
    n: samples.length,
    p50: r(percentile(samples, 50)),
    p99: r(percentile(samples, 99)),
    min: r(samples.length ? Math.min(...samples) : null),
    max: r(samples.length ? Math.max(...samples) : null),
  };
}

/** Exact decimal string of `num / 10^scale` (no floats). */
export function decimalString(num: bigint, scale: number): string {
  const neg = num < 0n;
  const s = (neg ? -num : num).toString().padStart(scale + 1, "0");
  const int = scale === 0 ? s : s.slice(0, -scale);
  const frac = scale === 0 ? "" : s.slice(-scale).replace(/0+$/, "");
  return `${neg ? "-" : ""}${int}${frac ? `.${frac}` : ""}`;
}

/** Micros → decimal string. */
export const usd = (micros: bigint | null | undefined): string | null =>
  micros === null || micros === undefined ? null : decimalString(micros, 6);

export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
