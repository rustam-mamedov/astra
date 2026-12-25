/** mulberry32 — tiny, fast, deterministic 32-bit PRNG. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Convenience wrapper over a [0, 1) generator. */
export class Rng {
  private readonly gen: () => number;

  constructor(gen: () => number) {
    this.gen = gen;
  }

  static seeded(seed: number): Rng {
    return new Rng(mulberry32(seed));
  }

  /** Non-deterministic generator for the live simulator. */
  static live(): Rng {
    return new Rng(Math.random);
  }

  next(): number {
    return this.gen();
  }

  range(min: number, max: number): number {
    return min + (max - min) * this.gen();
  }

  /** Inclusive integer range. */
  int(min: number, max: number): number {
    return Math.floor(this.range(min, max + 1));
  }

  chance(p: number): boolean {
    return this.gen() < p;
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.gen() * items.length)]!;
  }

  /** Standard normal via Box–Muller. */
  normal(): number {
    const u = Math.max(this.gen(), 1e-12);
    const v = this.gen();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  hex(length: number): string {
    let s = "";
    for (let i = 0; i < length; i++) s += Math.floor(this.gen() * 16).toString(16);
    return s;
  }

  shuffle<T>(items: T[]): T[] {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(this.gen() * (i + 1));
      [items[i], items[j]] = [items[j]!, items[i]!];
    }
    return items;
  }
}
