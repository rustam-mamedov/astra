import { asyncBufferFromFile, parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";

export type Row = Record<string, unknown>;

/** Every row of a Parquet file as an object (int64 columns come back as bigint). */
export async function readParquet(path: string, columns?: string[]): Promise<Row[]> {
  const file = await asyncBufferFromFile(path);
  return (await parquetReadObjects({ file, compressors, ...(columns ? { columns } : {}) })) as Row[];
}

/** A µs timestamp column (bigint / number / numeric string) → ms. */
export function usToMs(v: unknown): number {
  if (typeof v === "bigint") return Number(v / 1000n);
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) throw new TypeError(`bad µs timestamp ${String(v)}`);
  return Math.floor(n / 1000);
}
