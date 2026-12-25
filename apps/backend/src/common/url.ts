/**
 * Venue endpoints carry credentials (L2 headers, the Relayer key, the user-WS auth frame), so plain
 * `http:` / `ws:` is accepted only for loopback hosts: local fakes and tests. Everything else must be TLS.
 */

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK.test(hostname);
}

/** `true` when `v` parses, uses one of `secure`, or uses one of `insecure` on a loopback host. */
export function isAllowedUrl(v: string, secure: readonly string[], insecure: readonly string[] = []): boolean {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  if (secure.includes(u.protocol)) return true;
  return insecure.includes(u.protocol) && isLoopbackHost(u.hostname);
}
