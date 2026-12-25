import { describe, expect, it } from "vitest";
import { isAllowedUrl, isLoopbackHost } from "./url.js";

describe("isAllowedUrl", () => {
  it("accepts TLS anywhere and plain transports only on loopback", () => {
    expect(isAllowedUrl("https://clob.polymarket.com", ["https:"], ["http:"])).toBe(true);
    expect(isAllowedUrl("http://127.0.0.1:8080", ["https:"], ["http:"])).toBe(true);
    expect(isAllowedUrl("http://localhost:1/x", ["https:"], ["http:"])).toBe(true);
    expect(isAllowedUrl("ws://[::1]:9/ws", ["wss:"], ["ws:"])).toBe(true);
    expect(isAllowedUrl("http://clob.polymarket.com", ["https:"], ["http:"])).toBe(false);
    expect(isAllowedUrl("ws://ws-subscriptions-clob.polymarket.com/ws/user", ["wss:"], ["ws:"])).toBe(false);
    expect(isAllowedUrl("http://127.0.0.1.evil.example", ["https:"], ["http:"])).toBe(false);
    expect(isAllowedUrl("http://localhost.evil.example", ["https:"], ["http:"])).toBe(false);
    expect(isAllowedUrl("ftp://127.0.0.1", ["https:"], ["http:"])).toBe(false);
    expect(isAllowedUrl("not a url", ["https:"])).toBe(false);
  });

  it("recognises loopback host names", () => {
    expect(isLoopbackHost("127.1.2.3")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("10.0.0.1")).toBe(false);
  });
});
