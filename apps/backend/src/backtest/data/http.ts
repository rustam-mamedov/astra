import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Downloads of the backtest data: a GET with retries (429 honours `Retry-After`, 5xx and network
 * errors back off 1 s doubling), written to the cache atomically (temp file + rename). A file already in the
 * cache is never fetched again; a 404 is remembered as an empty `.missing` marker, so an absent day is not
 * asked for on every run.
 */

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface GetOptions {
  headers?: Record<string, string>;
  attempts?: number;
}

/** GET → body; 404 → `null`; other failures throw `HttpError` after the retries. */
export async function httpGet(url: string, o: GetOptions = {}): Promise<Buffer | null> {
  const attempts = o.attempts ?? 6;
  let delay = 1000;
  for (let a = 1; ; a++) {
    let status = 0;
    let message: string;
    try {
      let res = await fetch(url, { headers: o.headers, redirect: "manual" });
      // A redirect (Telonex → a presigned storage URL) is followed without our headers: the key stays with its API.
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (location) res = await fetch(new URL(location, url), { redirect: "follow" });
      if (res.ok) return Buffer.from(await res.arrayBuffer());
      if (res.status === 404) return null;
      status = res.status;
      message = (await res.text()).slice(0, 300);
      if (status === 401 || status === 403) throw new HttpError(status, `${status} ${message}`);
      if (status === 429) delay = Math.max(delay, Number(res.headers.get("retry-after") ?? "0") * 1000);
      else if (status < 500) throw new HttpError(status, `${status} ${message}`);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      message = err instanceof Error ? err.message : String(err);
    }
    if (a >= attempts)
      throw new HttpError(status, `GET ${url.split("?")[0]} failed after ${a} attempts: ${status} ${message}`);
    await sleep(delay);
    delay = Math.min(delay * 2, 60_000);
  }
}

const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

export async function writeAtomic(path: string, body: Buffer | string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, body);
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

/** Whether `path` is cached, known absent (a 404 before), or not fetched yet. */
export async function cacheState(path: string): Promise<"file" | "missing" | null> {
  if (await exists(path)) return "file";
  if (await exists(`${path}.missing`)) return "missing";
  return null;
}

/** The cached file at `path` (downloaded on first use), `null` when the source has none (404). */
export async function cachedGet(url: string, path: string, o: GetOptions = {}): Promise<string | null> {
  const state = await cacheState(path);
  if (state === "file") return path;
  if (state === "missing") return null;
  const body = await httpGet(url, o);
  if (body === null) {
    await writeAtomic(`${path}.missing`, "");
    return null;
  }
  await writeAtomic(path, body);
  return path;
}

/** Runs `fn` over `items` with at most `n` in flight; results keep the input order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  n: number,
  fn: (item: T, i: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}
