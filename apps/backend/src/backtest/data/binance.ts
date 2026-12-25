import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ReplayRecord } from "../../venues/sim/replay/records.js";
import { cachedGet } from "./http.js";

/**
 * Binance side of the historical data: the public 1-second klines of data.binance.vision
 * (`{SYMBOL}-1s-{date}.zip`, one CSV a UTC day). Each second becomes a `bookTicker` frame at the second's close
 * with bid = ask = the close — Binance is the strategy's fallback when PolyBolt is stale, and a 1 s close is
 * what its spot reads at that resolution. Timestamps are ms before 2025 and µs from 2025 on.
 */

const VISION = "https://data.binance.vision/data/spot/daily/klines";
const run = promisify(execFile);

export async function klineFile(cacheDir: string, symbol: string, date: string): Promise<string | null> {
  const name = `${symbol}-1s-${date}.zip`;
  return cachedGet(`${VISION}/${symbol}/1s/${name}`, join(cacheDir, "binance", symbol, name));
}

/** The CSV inside a kline zip (`unzip` of the system; the dev CLI runs on macOS / Linux). */
export async function klineCsv(zipPath: string): Promise<string> {
  const { stdout } = await run("unzip", ["-p", zipPath], { maxBuffer: 256 * 1024 * 1024, encoding: "utf8" });
  return stdout;
}

const toMs = (v: string) => {
  const n = Number(v);
  return n > 1e14 ? Math.floor(n / 1000) : n;
};

export function klineFrames(csv: string, symbol: string): ReplayRecord[] {
  const out: ReplayRecord[] = [];
  const stream = `${symbol.toLowerCase()}@bookTicker`;
  for (const line of csv.split("\n")) {
    if (!line || !/^\d/.test(line)) continue;
    const c = line.split(",");
    const open = toMs(c[0]!);
    const close = c[4]!;
    const qty = c[5] ?? "0";
    out.push({
      t: open + 1000,
      source: "binance",
      msg: { stream, data: { u: Math.floor(open / 1000), s: symbol, b: close, B: qty, a: close, A: qty } },
    });
  }
  return out;
}
