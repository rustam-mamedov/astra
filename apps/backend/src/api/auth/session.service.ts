import { createHash, randomBytes } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { KEYS } from "../../bus/keys.js";
import { ApiContext } from "../context.js";
import type { SessionInfo } from "../http/request.js";

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * Redis sessions: `astra:sess:<sha256(token)>` with a sliding TTL. The random 256-bit token lives only in the
 * cookie; Redis holds its hash, so a Redis dump does not reveal live cookies. A session also remembers which
 * password it was opened with: rotating `ADMIN_PASSWORD_HASH` ends every session, a stolen cookie included.
 */
@Injectable()
export class SessionService {
  constructor(private readonly ctx: ApiContext) {}

  get ttlMs(): number {
    return this.ctx.config.SESSION_TTL_DAYS * 86_400_000;
  }

  async create(username: string): Promise<{ token: string; info: SessionInfo }> {
    const token = randomBytes(32).toString("base64url");
    const tokenHash = hashToken(token);
    await this.ctx.redis.set(
      KEYS.session(tokenHash),
      JSON.stringify({ username, credential: this.credential, createdAt: Date.now() }),
      "PX",
      this.ttlMs,
    );
    return { token, info: { username, tokenHash } };
  }

  /** Resolves a cookie token and slides its TTL. */
  async resolve(token: string | undefined): Promise<SessionInfo | null> {
    if (!token || !TOKEN_RE.test(token)) return null;
    const tokenHash = hashToken(token);
    const raw = await this.ctx.redis.getex(KEYS.session(tokenHash), "PX", this.ttlMs);
    if (!raw) return null;
    try {
      const v = JSON.parse(raw) as { username?: unknown; credential?: unknown };
      if (v.username !== this.ctx.config.ADMIN_USERNAME || v.credential !== this.credential) return null;
      return { username: v.username, tokenHash };
    } catch {
      return null;
    }
  }

  /** Which of these sessions no longer exist (expired or logged out). */
  async expired(tokenHashes: string[]): Promise<string[]> {
    if (tokenHashes.length === 0) return [];
    const values = await this.ctx.redis.mget(tokenHashes.map((h) => KEYS.session(h)));
    return tokenHashes.filter((_, i) => values[i] === null);
  }

  private get credential(): string {
    return createHash("sha256").update(this.ctx.config.ADMIN_PASSWORD_HASH).digest("hex");
  }

  async destroy(tokenHash: string): Promise<void> {
    await this.ctx.redis.del(KEYS.session(tokenHash));
  }
}
