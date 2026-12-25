import { describe, expect, it } from "vitest";
import { rateLimitBucket } from "./client-ip.js";

describe("rateLimitBucket", () => {
  it("keeps IPv4 and unwraps IPv4-mapped IPv6", () => {
    expect(rateLimitBucket("203.0.113.7")).toBe("203.0.113.7");
    expect(rateLimitBucket("::ffff:203.0.113.7")).toBe("203.0.113.7");
  });

  it("groups IPv6 by /64 whatever the notation", () => {
    const bucket = "2001:0db8:0001:0002::/64";
    expect(rateLimitBucket("2001:db8:1:2::1")).toBe(bucket);
    expect(rateLimitBucket("2001:db8:1:2:ffff:ffff:ffff:ffff")).toBe(bucket);
    expect(rateLimitBucket("2001:DB8:1:2:0:0:0:9")).toBe(bucket);
    expect(rateLimitBucket("fe80::1%eth0")).toBe("fe80:0000:0000:0000::/64");
    expect(rateLimitBucket("::1")).toBe("0000:0000:0000:0000::/64");
    expect(rateLimitBucket("64:ff9b::203.0.113.7")).toBe("0064:ff9b:0000:0000::/64");
    expect(rateLimitBucket("2001:db8:1:3::1")).not.toBe(bucket);
  });

  it("passes through anything that is not an IP", () => {
    expect(rateLimitBucket("unknown")).toBe("unknown");
  });
});
