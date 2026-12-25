import { getRandomValues } from "node:crypto";

/**
 * Time-sortable id for every entity and command: a UUIDv7 (RFC 9562) — 48-bit Unix ms, then a 42-bit
 * counter seeded at random every millisecond and incremented within it (method 1 of RFC 9562, as the `uuidv7`
 * package does), then 32 random bits; ids of one process increase strictly. Built straight into the string from a buffer of
 * random words: the package's per-id byte array, 8-word refills and string concatenation were a visible share of the
 * engine thread.
 */
export const newId = (): string => ids.next(Date.now());

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Char codes of the hex digits. */
const H = Array.from("0123456789abcdef", (c) => c.charCodeAt(0));
const DASH = 45;
const MAX_COUNTER = 2 ** 42 - 1;
/** A clock step back beyond this starts over from the clock (ids stop increasing), as in the package. */
const ROLLBACK_MS = 10_000;

export class UuidV7 {
  private ts = -1;
  private counter = 0;
  private readonly words = new Uint32Array(256);
  private cursor = this.words.length;

  next(nowMs: number): string {
    if (nowMs > this.ts || nowMs + ROLLBACK_MS < this.ts) {
      this.ts = nowMs;
      this.reset();
    } else if (++this.counter > MAX_COUNTER) {
      this.ts++;
      this.reset();
    }
    const hi = Math.trunc(this.ts / 2 ** 16); // top 32 bits of the 48
    const lo = this.ts % 2 ** 16;
    const a = 0x7000 | Math.trunc(this.counter / 2 ** 30); // version 7, counter bits 41…30
    const b = this.counter % 2 ** 30; // counter bits 29…0 (the variant goes above)
    const v = 0x80 | (b >>> 24);
    const r = this.random();
    // One flat string (a concatenation would build a rope of 20 pieces).
    // prettier-ignore
    return String.fromCharCode(
      H[hi >>> 28]!, H[(hi >>> 24) & 15]!, H[(hi >>> 20) & 15]!, H[(hi >>> 16) & 15]!, H[(hi >>> 12) & 15]!, H[(hi >>> 8) & 15]!, H[(hi >>> 4) & 15]!, H[hi & 15]!, DASH,
      H[lo >>> 12]!, H[(lo >>> 8) & 15]!, H[(lo >>> 4) & 15]!, H[lo & 15]!, DASH,
      H[a >>> 12]!, H[(a >>> 8) & 15]!, H[(a >>> 4) & 15]!, H[a & 15]!, DASH,
      H[v >>> 4]!, H[v & 15]!, H[(b >>> 20) & 15]!, H[(b >>> 16) & 15]!, DASH,
      H[(b >>> 12) & 15]!, H[(b >>> 8) & 15]!, H[(b >>> 4) & 15]!, H[b & 15]!,
      H[r >>> 28]!, H[(r >>> 24) & 15]!, H[(r >>> 20) & 15]!, H[(r >>> 16) & 15]!, H[(r >>> 12) & 15]!, H[(r >>> 8) & 15]!, H[(r >>> 4) & 15]!, H[r & 15]!,
    );
  }

  private reset(): void {
    this.counter = this.random() * 0x400 + (this.random() & 0x3ff);
  }

  private random(): number {
    if (this.cursor >= this.words.length) {
      getRandomValues(this.words);
      this.cursor = 0;
    }
    return this.words[this.cursor++]!;
  }
}

const ids = new UuidV7();
