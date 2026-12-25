import { IDEMPOTENCY_HEADER } from "@astra/shared";
import type { FastifyRequest } from "fastify";
import { UUID_RE } from "../../common/ids.js";
import { ApiError } from "../../common/errors.js";

/**
 * Money mutations require `Idempotency-Key` (a uuid per dialog opening); it becomes the
 * command id, so a retry joins the in-flight command or gets the cached engine reply.
 */
export function requireIdempotencyKey(req: FastifyRequest): string {
  const raw = req.headers[IDEMPOTENCY_HEADER.toLowerCase()];
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (!v) throw new ApiError("VALIDATION", `Missing ${IDEMPOTENCY_HEADER} header`);
  if (!UUID_RE.test(v)) throw new ApiError("VALIDATION", `${IDEMPOTENCY_HEADER} must be a UUID`);
  return v.toLowerCase();
}
