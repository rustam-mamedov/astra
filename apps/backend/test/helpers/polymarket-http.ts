import { readFileSync } from "node:fs";
import { MockAgent } from "undici";
import { HttpTransport } from "../../src/venues/transport.js";

/** Test helpers: fixtures captured from the live APIs and an undici `MockAgent` behind `HttpTransport`. */

export function fixture(name: string): string {
  return readFileSync(new URL(`../fixtures/polymarket/${name}`, import.meta.url), "utf8");
}

export interface MockHttp {
  agent: MockAgent;
  transport: HttpTransport;
  /** Paths (with query) that were requested, in order. */
  seen: string[];
  /** Answers GETs whose URL matches `match` (`times` defaults to 1). */
  on(match: (url: URL) => boolean, status: number, body: string | object, times?: number): void;
}

export function mockHttp(origin: string, service = "test"): MockHttp {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const pool = agent.get(origin);
  const seen: string[] = [];
  const on: MockHttp["on"] = (match, status, body, times = 1) => {
    pool
      .intercept({ path: (p: string) => match(new URL(p, origin)), method: "GET" })
      .reply((opts) => {
        seen.push(opts.path);
        return {
          statusCode: status,
          data: typeof body === "string" ? body : JSON.stringify(body),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      })
      .times(times);
  };
  const transport = new HttpTransport({ origin, service, dispatcher: agent });
  return { agent, transport, seen, on };
}
