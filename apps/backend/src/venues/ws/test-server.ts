import { WebSocketServer, type WebSocket } from "ws";
import type { WsLogger } from "./resilient-ws.js";

/** Local `ws` server on port 0 for the venue WS tests (no real network). */

export interface ServerConn {
  socket: WebSocket;
  /** Request path + query of the upgrade request. */
  path: string;
  messages: string[];
  closed: boolean;
  send(v: unknown): void;
  /** Resolves with the `n`-th message (0-based) of this connection. */
  message(n: number, timeoutMs?: number): Promise<string>;
  json(n: number, timeoutMs?: number): Promise<Record<string, unknown>>;
}

export class TestWsServer {
  readonly conns: ServerConn[] = [];
  /** Called for every text message; return `true` to consume it (not recorded). */
  onMessage: ((conn: ServerConn, text: string) => boolean | void) | undefined;
  onConnection: ((conn: ServerConn) => void) | undefined;

  private constructor(
    private readonly wss: WebSocketServer,
    readonly url: string,
  ) {
    wss.on("connection", (socket, req) => {
      const conn: ServerConn = {
        socket,
        path: req.url ?? "/",
        messages: [],
        closed: false,
        send: (v) => socket.send(typeof v === "string" ? v : JSON.stringify(v)),
        message: (n, timeoutMs = 2_000) =>
          waitFor(() => conn.messages.length > n, timeoutMs, `message #${n}`).then(() => conn.messages[n]!),
        json: async (n, timeoutMs) => JSON.parse(await conn.message(n, timeoutMs)) as Record<string, unknown>,
      };
      socket.on("message", (data) => {
        const text = data.toString();
        if (this.onMessage?.(conn, text) === true) return;
        conn.messages.push(text);
      });
      socket.on("close", () => {
        conn.closed = true;
      });
      this.conns.push(conn);
      this.onConnection?.(conn);
    });
  }

  static start(): Promise<TestWsServer> {
    return new Promise((resolve) => {
      const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" }, () => {
        const addr = wss.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        resolve(new TestWsServer(wss, `ws://127.0.0.1:${port}/ws`));
      });
    });
  }

  /** Resolves with the `n`-th connection (0-based). */
  conn(n: number, timeoutMs = 2_000): Promise<ServerConn> {
    return waitFor(() => this.conns.length > n, timeoutMs, `connection #${n}`).then(() => this.conns[n]!);
  }

  close(): Promise<void> {
    for (const c of this.wss.clients) c.terminate();
    return new Promise((resolve) => this.wss.close(() => resolve()));
  }
}

export async function waitFor(pred: () => boolean, timeoutMs = 2_000, what = "condition"): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Logger that records every call as one serialised line. */
export function captureLogger(): { logger: WsLogger; lines: string[] } {
  const lines: string[] = [];
  const rec = (level: string) => (obj: object, msg?: string) => {
    lines.push(
      `${level} ${msg ?? ""} ${JSON.stringify(obj, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))}`,
    );
  };
  return { logger: { debug: rec("debug"), info: rec("info"), warn: rec("warn"), error: rec("error") }, lines };
}
