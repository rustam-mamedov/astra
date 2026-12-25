import { createHash, timingSafeEqual } from "node:crypto";
import { Body, Controller, Get, HttpCode, Post, Req, Res } from "@nestjs/common";
import { SESSION_COOKIE, type Session } from "@astra/shared";
import { verify } from "argon2";
import { eq } from "drizzle-orm";
import type { FastifyReply } from "fastify";
import { z } from "zod";
import { KEYS } from "../../bus/keys.js";
import { ApiError } from "../../common/errors.js";
import { isValidTimezone } from "../../common/time.js";
import { cookieSecure } from "../../config/load.js";
import * as s from "../../db/schema.js";
import { ApiContext } from "../context.js";
import { CommandsService } from "../http/commands.service.js";
import { Public } from "../http/public.decorator.js";
import type { AstraRequest } from "../http/request.js";
import { zod } from "../http/zod.pipe.js";
import { ReadService } from "../read/read.service.js";
import { RealtimeService } from "../realtime/realtime.service.js";
import { SessionService } from "./session.service.js";
import { rateLimitBucket } from "../http/client-ip.js";

export const LOGIN_RATE_LIMIT = 5;
export const LOGIN_RATE_WINDOW_SEC = 60;

const LoginSchema = z.object({
  username: z.string().min(1).max(128),
  password: z.string().min(1).max(1024),
  timezone: z.string().max(64).optional(),
});

const sha = (v: string) => createHash("sha256").update(v).digest();

/** Auth: one admin user, argon2id, Redis sessions, `astra_sid` cookie. */
@Controller("auth")
export class AuthController {
  constructor(
    private readonly ctx: ApiContext,
    private readonly sessions: SessionService,
    private readonly read: ReadService,
    private readonly commands: CommandsService,
    private readonly realtime: RealtimeService,
  ) {}

  @Public()
  @Post("login")
  @HttpCode(200)
  async login(
    @Req() req: AstraRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
    @Body(zod(LoginSchema)) body: z.infer<typeof LoginSchema>,
  ): Promise<Session> {
    // Every attempt counts: 5 per minute per client IP, IPv6 per /64 (the proxy IP is trusted only when configured).
    const key = KEYS.loginRate(rateLimitBucket(req.ip));
    const [[, attempts]] = (await this.ctx.redis.multi().incr(key).expire(key, LOGIN_RATE_WINDOW_SEC, "NX").exec()) as [
      [Error | null, number],
    ];
    if (attempts > LOGIN_RATE_LIMIT)
      throw new ApiError("RATE_LIMITED", "Too many login attempts. Try again in a minute.");

    const { ADMIN_USERNAME, ADMIN_PASSWORD_HASH } = this.ctx.config;
    const userOk = timingSafeEqual(sha(body.username), sha(ADMIN_USERNAME));
    // Always verify, so a wrong username costs the same time as a wrong password.
    const passOk = await verify(ADMIN_PASSWORD_HASH, body.password).catch(() => false);
    if (!userOk || !passOk) {
      this.ctx.log.warn({ ip: req.ip }, "login failed");
      throw new ApiError("UNAUTHORIZED", "Invalid username or password");
    }

    const { token, info } = await this.sessions.create(ADMIN_USERNAME);
    this.setCookie(reply, token);
    this.ctx.log.info({ ip: req.ip }, "login");
    if (body.timezone && isValidTimezone(body.timezone)) await this.saveTimezone(body.timezone);
    req.astraSession = info;
    return { username: ADMIN_USERNAME };
  }

  @Public()
  @Post("logout")
  @HttpCode(204)
  async logout(@Req() req: AstraRequest, @Res({ passthrough: true }) reply: FastifyReply): Promise<void> {
    const session = req.astraSession;
    if (session) {
      await this.sessions.destroy(session.tokenHash);
      this.realtime.disconnectSession(session.tokenHash);
    }
    reply.clearCookie(SESSION_COOKIE, this.cookieOptions());
  }

  /** `200 { username }` or `401 UNAUTHORIZED`. Also refreshes the cookie lifetime (sliding session). */
  @Get("me")
  me(@Req() req: AstraRequest, @Res({ passthrough: true }) reply: FastifyReply): Session {
    const token = req.cookies[SESSION_COOKIE];
    if (token) this.setCookie(reply, token);
    return { username: (req.astraSession as { username: string }).username };
  }

  private cookieOptions() {
    const c = this.ctx.config;
    return {
      httpOnly: true,
      sameSite: "strict" as const,
      path: "/",
      secure: cookieSecure(c),
    };
  }

  private setCookie(reply: FastifyReply, token: string): void {
    reply.setCookie(SESSION_COOKIE, token, { ...this.cookieOptions(), maxAge: this.sessions.ttlMs / 1000 });
  }

  private async saveTimezone(timezone: string): Promise<void> {
    try {
      const current = await this.read.timezone();
      if (current === timezone) return;
      await this.ctx.db.update(s.settings).set({ timezone, updatedAt: new Date() }).where(eq(s.settings.id, 1));
      await this.commands.relay("system", { type: "system", state: await this.read.systemState() });
    } catch (err) {
      this.ctx.log.warn({ err: String(err) }, "could not save the timezone");
    }
  }
}
