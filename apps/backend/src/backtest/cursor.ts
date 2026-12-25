import type { ReplayRecord } from "../venues/sim/replay/records.js";

/**
 * Records of a backtest: one sorted array (a fixture), or batches in time order from an async source
 * (a month of cached days, one day at a time — the whole month never sits in memory). The driver peeks the next
 * record's time and takes the records up to an instant; a batch is pulled only when the previous one is used up.
 */

export type RecordInput = readonly ReplayRecord[] | AsyncIterable<readonly ReplayRecord[]>;

export class RecordCursor {
  private batch: readonly ReplayRecord[] = [];
  private i = 0;
  private readonly it: AsyncIterator<readonly ReplayRecord[]> | null;
  private done = false;
  /** Records taken so far. */
  count = 0;
  /** Time of the last record taken (or seen when exhausted). */
  lastT: number | null = null;

  constructor(input: RecordInput) {
    if (Array.isArray(input)) {
      this.batch = input as readonly ReplayRecord[];
      this.it = null;
      this.done = true;
    } else {
      this.it = (input as AsyncIterable<readonly ReplayRecord[]>)[Symbol.asyncIterator]();
    }
  }

  /** Time of the next record, `Infinity` when the input is exhausted. */
  async peek(): Promise<number> {
    while (this.i >= this.batch.length) {
      if (this.done || !this.it) return Infinity;
      const r = await this.it.next();
      if (r.done) {
        this.done = true;
        return Infinity;
      }
      this.batch = r.value;
      this.i = 0;
    }
    return this.batch[this.i]!.t;
  }

  /** Whether no record is left (valid after `peek`). */
  get exhausted(): boolean {
    return this.done && this.i >= this.batch.length;
  }

  /** Hands every record with `t <= until` (strictly `< until` with `strict`) to `fn`, in order. */
  async takeUntil(until: number, fn: (r: ReplayRecord) => void, strict = false): Promise<void> {
    for (;;) {
      const t = await this.peek();
      if (t === Infinity || (strict ? t >= until : t > until)) return;
      const r = this.batch[this.i++]!;
      this.count++;
      this.lastT = r.t;
      fn(r);
    }
  }
}
