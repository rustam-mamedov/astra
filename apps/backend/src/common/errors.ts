import { API_ERROR_STATUS, ApiError, type ApiErrorBody } from "@astra/shared";

export { ApiError };

export const notFound = (what: string) => new ApiError("NOT_FOUND", `${what} not found`);
export const validation = (message: string, details?: unknown) => new ApiError("VALIDATION", message, details);

/**
 * The first line of an error message, capped: what a log line or notification in the UI shows. RPC and driver
 * errors carry the request, the URL or the query below it — those stay in pino.
 */
export function shortErrorText(err: unknown, max = 160): string {
  const first = (err instanceof Error ? err.message : String(err)).split("\n")[0]!.trim();
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}

/** HTTP status and body for any thrown value. Unknown errors become a generic `INTERNAL` (no internals leak). */
export function toErrorResponse(err: unknown): { status: number; body: ApiErrorBody } {
  if (err instanceof ApiError) {
    const error: ApiErrorBody["error"] = { code: err.code, message: err.message };
    if (err.details !== undefined) error.details = err.details;
    return { status: API_ERROR_STATUS[err.code], body: { error } };
  }
  return { status: 500, body: { error: { code: "INTERNAL", message: "Internal server error" } } };
}

/**
 * Maps a Fastify / Nest framework error (bad JSON, body too large, unknown route, …) onto the API codes.
 * Returns `undefined` when the value is not a recognised framework error.
 */
export function fromFrameworkError(err: unknown): ApiError | undefined {
  if (err instanceof ApiError) return err;
  if (typeof err !== "object" || err === null) return undefined;
  const e = err as { statusCode?: unknown; status?: unknown; code?: unknown; message?: unknown };
  const status = typeof e.statusCode === "number" ? e.statusCode : typeof e.status === "number" ? e.status : undefined;
  if (status === undefined) return undefined;
  if (status === 404) return new ApiError("NOT_FOUND", "Not found");
  if (status === 413) return new ApiError("VALIDATION", "Request body is too large");
  if (status === 415) return new ApiError("VALIDATION", "Unsupported content type");
  if (status === 429) return new ApiError("RATE_LIMITED", "Too many requests");
  if (status === 401) return new ApiError("UNAUTHORIZED", "Not authenticated");
  if (status >= 400 && status < 500) {
    const msg =
      e.code === "FST_ERR_CTP_INVALID_JSON_BODY" || e.code === "FST_ERR_CTP_EMPTY_JSON_BODY"
        ? "Malformed JSON body"
        : "Bad request";
    return new ApiError("VALIDATION", msg);
  }
  return undefined;
}
