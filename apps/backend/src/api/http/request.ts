import type {} from "@fastify/cookie";
import type { FastifyRequest } from "fastify";

export interface SessionInfo {
  username: string;
  /** sha256 of the session token (the Redis key suffix); never the token itself. */
  tokenHash: string;
}

export type AstraRequest = FastifyRequest & { astraSession?: SessionInfo };
