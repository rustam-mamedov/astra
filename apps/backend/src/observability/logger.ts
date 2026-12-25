import { destination, pino, symbols, type LoggerOptions, type Logger } from "pino";

/** Keys that are never logged, at any depth up to 4. */
const SECRET_KEYS = [
  "privateKey",
  "relayerApiKey",
  "secret",
  "secrets",
  "passphrase",
  "apiKey",
  "password",
  "passwordHash",
  "authorization",
  "cookie",
  "set-cookie",
  "clobCreds",
  "wrappedDek",
  "masterKey",
  "transitKey",
  // Polymarket / Relayer auth headers (lower-cased by Node).
  "poly_address",
  "poly_signature",
  "poly_timestamp",
  "poly_api_key",
  "poly_passphrase",
  "poly_nonce",
  "POLY_ADDRESS",
  "POLY_SIGNATURE",
  "POLY_TIMESTAMP",
  "POLY_API_KEY",
  "POLY_PASSPHRASE",
  "POLY_NONCE",
  "relayer_api_key",
  "relayer_api_key_address",
  "RELAYER_API_KEY",
  "RELAYER_API_KEY_ADDRESS",
];

const key = (k: string) => (/^[A-Za-z_$][\w$]*$/.test(k) ? `.${k}` : `["${k}"]`);

export const REDACT_PATHS: string[] = [
  ...SECRET_KEYS.flatMap((k) => [k.includes("-") ? `["${k}"]` : k, `*${key(k)}`, `*.*${key(k)}`, `*.*.*${key(k)}`]),
  "input.privateKey",
  "input.relayerApiKey",
  "payload.input.privateKey",
  "payload.input.relayerApiKey",
];

export function loggerOptions(level: string, name: string, pretty = false): LoggerOptions {
  return {
    level,
    name,
    base: { proc: name },
    redact: { paths: REDACT_PATHS, censor: "[redacted]" },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    ...(pretty
      ? { transport: { target: "pino-pretty", options: { singleLine: true, translateTime: "SYS:HH:MM:ss.l" } } }
      : {}),
  };
}

/**
 * `async`: stdout through a non-blocking SonicBoom: no synchronous I/O on the engine main thread.
 * Buffered lines are lost on a hard exit unless `flushLogSync` runs first.
 */
export function createLogger(level: string, name: string, opts: { async?: boolean } = {}): Logger {
  const pretty = usePretty();
  if (pretty || !opts.async) return pino(loggerOptions(level, name, pretty));
  return pino(loggerOptions(level, name), destination({ dest: 1, sync: false }));
}

/** Writes out whatever an async logger still buffers; call right before `process.exit`. */
export function flushLogSync(log: Logger): void {
  const stream = (log as unknown as Record<symbol, { flushSync?: () => void } | undefined>)[symbols.streamSym];
  try {
    stream?.flushSync?.();
  } catch {
    // Nothing to flush yet (the stream is still opening) or stdout is gone.
  }
}

/** Pretty output only in an interactive dev terminal (pino-pretty is a dev dependency). */
export function usePretty(): boolean {
  return process.env.NODE_ENV === "development" && process.stdout.isTTY === true && process.env.LOG_PRETTY !== "0";
}
