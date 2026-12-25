import { Catch, HttpException, type ArgumentsHost, type ExceptionFilter } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Logger } from "pino";
import { ApiError, fromFrameworkError, toErrorResponse } from "../../common/errors.js";

/**
 * Every error leaves the api as `{ error: { code, message, details? } }` with the status of
 * `API_ERROR_STATUS`. Unknown errors are logged and become a generic `500 INTERNAL`.
 */
@Catch()
export class ApiErrorFilter implements ExceptionFilter {
  constructor(private readonly log: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const reply = http.getResponse<FastifyReply>();
    const req = http.getRequest<FastifyRequest>();
    const mapped = mapError(exception);
    const { status, body } = toErrorResponse(mapped);
    if (status >= 500 && !(mapped instanceof ApiError && mapped.code !== "INTERNAL")) {
      this.log.error({ err: exception, method: req?.method, url: req?.url }, "request failed");
    }
    if (reply.sent) return;
    void reply.status(status).header("content-type", "application/json; charset=utf-8").send(body);
  }
}

export function mapError(exception: unknown): unknown {
  if (exception instanceof ApiError) return exception;
  if (exception instanceof HttpException) {
    return fromFrameworkError({ statusCode: exception.getStatus() }) ?? exception;
  }
  return fromFrameworkError(exception) ?? exception;
}
