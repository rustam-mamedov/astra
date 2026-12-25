import { afterEach, describe, expect, it, vi } from "vitest";
import { EngineLock, RELEASE_SCRIPT, RENEW_SCRIPT, type LockRedis } from "./engine-lock.js";

/** In-memory Redis with the three operations the lock uses, honouring PX expiry. */
class FakeLockRedis implements LockRedis {
  store = new Map<string, { v: string; exp: number }>();
  down = false;
  private live(k: string) {
    const e = this.store.get(k);
    if (e && e.exp <= Date.now()) this.store.delete(k);
    return this.store.get(k);
  }
  async set(k: string, v: string, _px: "PX", ttl: number, _nx: "NX"): Promise<"OK" | null> {
    if (this.down) throw new Error("ECONNREFUSED");
    if (this.live(k)) return null;
    this.store.set(k, { v, exp: Date.now() + ttl });
    return "OK";
  }
  async eval(
    script: string,
    _n: number,
    k: string | number,
    v: string | number,
    ttl?: string | number,
  ): Promise<unknown> {
    if (this.down) throw new Error("ECONNREFUSED");
    const cur = this.live(String(k));
    if (script === RENEW_SCRIPT) {
      if (cur?.v === v) {
        cur.exp = Date.now() + Number(ttl);
        return 1;
      }
      if (!cur) {
        this.store.set(String(k), { v: String(v), exp: Date.now() + Number(ttl) });
        return 2;
      }
      return 0;
    }
    if (script === RELEASE_SCRIPT) {
      if (cur?.v === v) {
        this.store.delete(String(k));
        return 1;
      }
      return 0;
    }
    throw new Error("unknown script");
  }
}

const K = "astra:engine:lock";
const locks: EngineLock[] = [];
const make = (r: LockRedis, id: string, onLost = vi.fn()) => {
  const l = new EngineLock(r, id, { onLost, acquireTimeoutMs: 200, retryMs: 20, ttlMs: 1_000, renewMs: 60_000 }, K);
  locks.push(l);
  return { l, onLost };
};
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(locks.splice(0).map((l) => l.release()));
});

describe("EngineLock", () => {
  it("is exclusive: a second instance fails after the acquire timeout", async () => {
    const r = new FakeLockRedis();
    await make(r, "a").l.acquire();
    const t0 = Date.now();
    await expect(make(r, "b").l.acquire()).rejects.toThrow(/held by another instance/);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
    expect(r.store.get(K)?.v).toBe("a");
  });

  it("hands over once the holder releases (compare-and-delete)", async () => {
    const r = new FakeLockRedis();
    const a = make(r, "a").l;
    await a.acquire();
    const b = make(r, "b").l;
    const pending = b.acquire();
    await a.release();
    await pending;
    expect(r.store.get(K)?.v).toBe("b");
    await a.release(); // not ours any more: no effect
    expect(r.store.get(K)?.v).toBe("b");
  });

  it("renews, and re-acquires an expired key", async () => {
    const r = new FakeLockRedis();
    const a = make(r, "a").l;
    await a.acquire();
    expect(await a.renew()).toBe("renewed");
    r.store.delete(K);
    expect(await a.renew()).toBe("reacquired");
    expect(r.store.get(K)?.v).toBe("a");
  });

  it("reports loss once when another instance holds the key", async () => {
    const r = new FakeLockRedis();
    const { l: a, onLost } = make(r, "a");
    await a.acquire();
    r.store.set(K, { v: "b", exp: Date.now() + 10_000 });
    expect(await a.renew()).toBe("lost");
    expect(await a.renew()).toBe("lost");
    expect(onLost).toHaveBeenCalledOnce();
    expect(a.isLost).toBe(true);
    await a.release();
    expect(r.store.get(K)?.v).toBe("b");
  });

  it("keeps running when Redis is unreachable during renewal", async () => {
    const r = new FakeLockRedis();
    const onRenewError = vi.fn();
    const onLost = vi.fn();
    const a = new EngineLock(r, "a", { onLost, onRenewError, acquireTimeoutMs: 100, renewMs: 60_000 }, K);
    locks.push(a);
    await a.acquire();
    r.down = true;
    expect(await a.renew()).toBe("error");
    expect(onRenewError).toHaveBeenCalledOnce();
    expect(onLost).not.toHaveBeenCalled();
    r.down = false;
    expect(await a.renew()).toBe("renewed");
  });

  it("retries while Redis is not reachable yet", async () => {
    const r = new FakeLockRedis();
    r.down = true;
    const a = make(r, "a").l;
    const p = a.acquire();
    setTimeout(() => (r.down = false), 50);
    await p;
    expect(r.store.get(K)?.v).toBe("a");
  });
});
