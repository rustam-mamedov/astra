import { isIPv4, isIPv6 } from "node:net";

/**
 * Rate-limit bucket of a client address: IPv4 as is, IPv4-mapped IPv6 as its IPv4, other IPv6 by its /64
 * (one subscriber usually owns a whole /64, so per-address buckets would be trivially bypassed).
 */
export function rateLimitBucket(ip: string): string {
  if (isIPv4(ip)) return ip;
  const zoneless = ip.split("%")[0] ?? ip;
  if (!isIPv6(zoneless)) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(zoneless);
  if (mapped?.[1] && isIPv4(mapped[1])) return mapped[1];
  return `${expandIPv6(zoneless).slice(0, 4).join(":")}::/64`;
}

/** Eight 4-digit lowercase hextets. */
function expandIPv6(ip: string): string[] {
  let s = ip.toLowerCase();
  // Trailing dotted quad (e.g. `64:ff9b::1.2.3.4`) → two hextets.
  const quad = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (quad) {
    const [a, b, c, d] = quad.slice(1).map(Number) as [number, number, number, number];
    s = s.slice(0, quad.index) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", tail] = s.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array<string>(8 - h.length - t.length).fill("0"), ...t];
  return groups.map((g) => g.padStart(4, "0"));
}
