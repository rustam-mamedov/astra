/**
 * Lazy subscriptions: a key is wanted while someone holds a reference; after the last
 * `release` it lingers for `lingerMs` (60 s by default) before `onRemove`, so a bot restart or a series
 * rollover does not churn the upstream subscription.
 */

export interface InterestOptions<V> {
  lingerMs?: number;
  onAdd: (key: string, value: V) => void;
  onRemove: (key: string, value: V) => void;
}

interface Entry<V> {
  value: V;
  refs: number;
  timer: NodeJS.Timeout | undefined;
}

export class LingeringInterest<V> {
  readonly lingerMs: number;
  private readonly entries = new Map<string, Entry<V>>();

  constructor(private readonly opts: InterestOptions<V>) {
    this.lingerMs = opts.lingerMs ?? 60_000;
  }

  /** Adds a reference; `true` when the key is new (and `onAdd` ran). */
  acquire(key: string, value: V): boolean {
    const e = this.entries.get(key);
    if (e) {
      e.refs++;
      clearTimeout(e.timer);
      e.timer = undefined;
      return false;
    }
    this.entries.set(key, { value, refs: 1, timer: undefined });
    this.opts.onAdd(key, value);
    return true;
  }

  /** Drops a reference; at zero the key lingers, then `onRemove` runs. */
  release(key: string): void {
    const e = this.entries.get(key);
    if (!e || e.refs === 0) return;
    if (--e.refs > 0) return;
    const drop = () => {
      if (this.entries.get(key) !== e || e.refs > 0) return;
      this.entries.delete(key);
      this.opts.onRemove(key, e.value);
    };
    if (this.lingerMs <= 0) drop();
    else {
      e.timer = setTimeout(drop, this.lingerMs);
      e.timer.unref();
    }
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string): V | undefined {
    return this.entries.get(key)?.value;
  }

  /** Drops `key` right away without `onRemove` (e.g. the upstream rejected it). */
  forget(key: string): boolean {
    const e = this.entries.get(key);
    if (!e) return false;
    clearTimeout(e.timer);
    return this.entries.delete(key);
  }

  refs(key: string): number {
    return this.entries.get(key)?.refs ?? 0;
  }

  get size(): number {
    return this.entries.size;
  }

  entriesList(): [string, V][] {
    return [...this.entries].map(([k, e]) => [k, e.value]);
  }

  /** Forgets everything without calling `onRemove`. */
  clear(): void {
    for (const e of this.entries.values()) clearTimeout(e.timer);
    this.entries.clear();
  }
}
