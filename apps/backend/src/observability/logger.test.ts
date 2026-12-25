import { Writable } from "node:stream";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { loggerOptions } from "./logger.js";

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  return { log: pino(loggerOptions("info", "test"), stream), out: () => lines.join("") };
}

describe("log redaction", () => {
  it("censors secret keys at any depth up to 4", () => {
    const { log, out } = capture();
    log.info(
      {
        password: "p1-marker",
        privateKey: "k1-marker",
        req: { headers: { cookie: "astra_sid=c1-marker", authorization: "a1-marker", "set-cookie": "s1-marker" } },
        payload: { input: { privateKey: "k2-marker", relayerApiKey: "r2-marker", name: "Main" } },
        a: { b: { c: { passphrase: "pp-marker" } } },
        headers: { POLY_SIGNATURE: "sig-marker", poly_api_key: "pak-marker" },
      },
      "hello",
    );
    const text = out();
    expect(text).not.toMatch(/-marker/);
    expect(text).toContain("[redacted]");
    expect(text).toContain('"name":"Main"');
    expect(text).toContain('"proc":"test"');
  });
});
