import { Injectable, type CanActivate, type ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { CLIENT_HEADER, CLIENT_HEADER_VALUE, SESSION_COOKIE } from "@astra/shared";
import { ApiError } from "../../common/errors.js";
import { SessionService } from "../auth/session.service.js";
import { PUBLIC_KEY } from "./public.decorator.js";
import type { AstraRequest } from "./request.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Session cookie check for every route not marked `@Public()`. */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AstraRequest>();
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, [context.getHandler(), context.getClass()]);
    const session = await this.sessions.resolve(req.cookies?.[SESSION_COOKIE]);
    if (session) req.astraSession = session;
    if (isPublic) return true;
    if (!session) throw new ApiError("UNAUTHORIZED", "Not authenticated");
    return true;
  }
}

/** CSRF: `SameSite=Strict` plus the mandatory `X-Astra-Client: web` on every non-GET request. */
@Injectable()
export class CsrfGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AstraRequest>();
    if (SAFE_METHODS.has(req.method)) return true;
    if (req.headers[CLIENT_HEADER.toLowerCase()] !== CLIENT_HEADER_VALUE) {
      throw new ApiError("VALIDATION", `Missing ${CLIENT_HEADER} header`);
    }
    return true;
  }
}
