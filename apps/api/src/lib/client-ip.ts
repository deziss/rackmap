import type { Context } from "hono";
import { env } from "../env.js";

/**
 * Caller IP for audit records, rate-limit keys and SSH CA source-IP pins.
 *
 * Everything this value guards is forgeable if it is derived wrongly:
 * `middleware/rate-limit.ts` keys throttles as `peer:${getClientIp(c)}`, so an
 * attacker who controls it gets an unlimited supply of fresh sign-in and
 * vault-reveal buckets; the audit log records it as the actor address; and
 * `ssh-ca.service.ts` pins issued certificates to it when `requireSourceIp` is
 * set. `X-Forwarded-For` and `X-Real-IP` are client-supplied, so they are
 * honoured ONLY when TRUST_PROXY says a proxy in front of us overwrites them.
 *
 * Without a trusted proxy we fall back to the socket's remote address, which
 * the client cannot choose. Two rules narrow that further:
 *
 *  - With no socket address to compare against (unix socket, no peer reported),
 *    nothing can vouch for a forwarded header, so this reports `unknown` rather
 *    than believing it. That fails closed: the SSH CA path refuses to sign an
 *    IP-pinned certificate for `unknown`.
 *  - The answer is canonical (lowercase, zero-compressed, IPv4-mapped folded,
 *    zone id dropped) rather than the caller's own spelling, because it is a
 *    cache key. See `validate`.
 *
 * Lives in its own module rather than in middleware/session.ts because the
 * audit layer needs it, and session -> auth -> audit would otherwise form an
 * import cycle.
 */
export function getClientIp(c: Context): string {
  const peer = validate(getSocketAddress(c));

  if (!env.TRUST_PROXY) {
    return peer ?? "unknown";
  }

  // Every branch below lets a client-supplied header speak for the client, which
  // is only meaningful if there is a socket to check that header against. With no
  // peer address — a unix socket, a test harness, or a platform that did not
  // report one — the header cannot be attributed to anything, and its first line
  // would become the caller's identity: arbitrary rate-limit buckets and forged
  // audit provenance. `unknown` is the safe answer, and it fails closed where it
  // matters (the SSH CA path refuses to sign an IP-pinned cert for `unknown`).
  if (!peer) return "unknown";

  const chain = splitForwardedFor(c.req.header("x-forwarded-for"));

  if (chain.length === 0) {
    // No XFF at all. `X-Real-IP` is only as trustworthy as the proxy the operator
    // claims to run, so when proxy addresses are declared the peer has to be one
    // of them. With none declared (the shipped single-hop default) the operator
    // has asserted that only the bundled proxy can reach this port, so a bare
    // `X-Real-IP` is preferred over nothing; it is never allowed to be anything
    // but a real address.
    if (trustedProxies().length > 0 && !isTrustedProxy(peer)) return peer;
    return validate(c.req.header("x-real-ip")) ?? peer;
  }

  if (trustedProxies().length === 0) {
    // TRUST_PROXY on but no proxy addrs named: the shipped default, and
    // correct for the bundled single-hop nginx.
    //
    // Take the LAST entry, not the first. nginx is configured with
    // `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for`, which
    // APPENDS the real peer to whatever the client already sent, so a request
    // bearing `X-Forwarded-For: 1.2.3.4` arrives as `1.2.3.4, <real client>`.
    // Reading [0] there reports the attacker's invented address: arbitrary
    // provenance in every audit row plus unbounded rate-limit bucket churn.
    // The rightmost entry was written by nginx from the socket and is not
    // forgeable.
    for (let i = chain.length - 1; i >= 0; i--) {
      const candidate = validate(chain[i]);
      if (candidate) return candidate;
    }
    return peer;
  }

  // Named proxies declared. If the immediate peer is not one of them, nothing
  // in the forwarded chain can have been written by anyone we trust, so the
  // chain is decoration on a direct client request: ignore it. (Better Auth
  // applies this same check first; without it, `TRUSTED_PROXY_CIDRS=10.0.0.0/8`
  // with an attacker connecting directly still lets them forge the chain.)
  if (!isTrustedProxy(peer)) return peer;

  // Peel hops right-to-left while they are inside a trusted range; the first
  // untrusted address is the client. Multi-hop case: with
  // `client -> CDN -> nginx -> app` and both declared, the chain is
  // `<client>, <CDN egress>, <nginx>` and we step past both proxies to <client>.
  for (let i = chain.length - 1; i >= 0; i--) {
    const candidate = validate(chain[i]);
    if (!candidate) break; // malformed hop: stop rather than trust past it
    if (!isTrustedProxy(candidate)) return candidate;
  }

  // Every hop was inside a declared range, so nothing in the chain is
  // attributable to a client: the leftmost entry is as likely to be invented as
  // genuine (`XFF: 10.9.9.9` through a 10/8 nginx reads back as
  // `10.9.9.9, 10.1.2.3`, both trusted). Reporting it would hand the caller a
  // rate-limit key of their choosing. Fall back to the socket peer, which the
  // client cannot choose.
  return peer;
}

function splitForwardedFor(header: string | undefined): string[] {
  if (!header) return [];
  // A repeated header is joined with ", " by the runtime, so one split covers both.
  return header
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Returns the address in canonical form, or null if it is not an address.
 *
 * Canonical, not verbatim: the return value is used verbatim as a rate-limit
 * cache key (`peer:${getClientIp(c)}`), in audit rows and in SSH CA source-IP
 * pins. Handing back the caller's own spelling lets one client mint unlimited
 * buckets by re-spelling its own address — `FE80::1` vs `fe80::1`,
 * `2001:0db8::1` vs `2001:db8::1`, `::ffff:1.2.3.4` vs `1.2.3.4` all parse to
 * the same host — which is the same limiter-defeat the leftmost-XFF bug was,
 * reached a different way. Canonicalising also drops a `%zone` suffix, so that
 * text cannot reach a log line or cache key either.
 */
function validate(value: string | null | undefined): string | null {
  if (!value) return null;
  return formatAddr(parseAddress(value));
}

/**
 * Strict parse to canonical text plus address family.
 *
 * For callers that must build something address-shaped out of a value that came
 * from elsewhere — the SSH CA source-IP pin is the one that matters, since a
 * wrong pin is a credential that is silently too wide or too narrow. It goes
 * through the same parser as everything above, in preference to a second
 * half-regex: the `isIpv6` helper it replaces rejected `::1` while accepting
 * partial addresses like `2001:db8`, which produced a `/128` pin for something
 * that was never a full address, and its IPv4 branch happily pinned `010.1.1.1`.
 * Returning canonical text also means the pin matches how the host actually
 * appears in logs and cache keys.
 */
export function canonicalAddress(
  value: string | null | undefined,
): { text: string; family: 4 | 6 } | null {
  if (!value) return null;
  const parsed = parseAddress(value);
  if (!parsed) return null;
  const folded = normalize(parsed);
  if (!folded) return null;
  const text = formatAddr(parsed);
  if (!text) return null;
  return { text, family: folded.bytes.length === 4 ? 4 : 6 };
}

/** Lowercase, zero-compressed, IPv4-mapped-IPv6 folded; null for non-addresses. */
function formatAddr(addr: Addr | null): string | null {
  if (!addr) return null;
  const folded = normalize(addr);
  if (!folded) return null;
  const bytes = folded.bytes;
  if (bytes.length === 4) {
    return `${bytes[0] ?? 0}.${bytes[1] ?? 0}.${bytes[2] ?? 0}.${bytes[3] ?? 0}`;
  }
  const groups: number[] = [];
  for (let i = 0; i < 8; i++) {
    groups.push(((bytes[i * 2] ?? 0) << 8) | (bytes[i * 2 + 1] ?? 0));
  }
  // Longest run of zero groups becomes `::` (RFC 5952), and only if it is at
  // least two groups wide, so `2001:db8:0:1::1` keeps its lone zero.
  let best = -1;
  let bestLen = 0;
  let run = -1;
  for (let i = 0; i < 8; i++) {
    if ((groups[i] ?? 0) === 0) {
      if (run === -1) run = i;
      const len = i - run + 1;
      if (len > bestLen) {
        best = run;
        bestLen = len;
      }
    } else {
      run = -1;
    }
  }
  if (bestLen < 2) return groups.map((g) => (g ?? 0).toString(16)).join(":");
  const head = groups.slice(0, best).map((g) => (g ?? 0).toString(16));
  const tail = groups.slice(best + bestLen).map((g) => (g ?? 0).toString(16));
  return `${head.join(":")}::${tail.join(":")}`;
}

// ── IP / CIDR parsing ────────────────────────────────────────────────────────
// `ipaddr`/`ip-address` are not installed and adding a dependency for one
// comparison is not worth it, so this is hand-rolled and covered by
// client-ip.test.ts.

interface Addr {
  bytes: Uint8Array;
  bits: number;
}

interface Cidr extends Addr {
  prefix: number;
}

/**
 * Parsed from TRUSTED_PROXY_CIDRS. Memoised against the raw string so a test
 * (or a future config reload) that changes env.TRUSTED_PROXY_CIDRS is not stuck
 * with the value present at first call. Invalid entries are dropped, never
 * fatal: env.ts owns startup reporting and this must not throw on import.
 */
let cidrSource: string | null = null;
let cidrCache: Cidr[] = [];

function trustedProxies(): Cidr[] {
  const raw = env.TRUSTED_PROXY_CIDRS.trim();
  if (raw === cidrSource) return cidrCache;
  cidrSource = raw;
  cidrCache = raw
    ? raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map(parseCidr)
        .filter((c): c is Cidr => c !== null)
    : [];
  return cidrCache;
}

function parseCidr(entry: string): Cidr | null {
  const slash = entry.indexOf("/");
  if (slash === -1) {
    const addr = normalize(parseAddress(entry));
    return addr ? { ...addr, prefix: addr.bits } : null;
  }
  const addr = normalize(parseAddress(entry.slice(0, slash)));
  const prefixText = entry.slice(slash + 1);
  if (!addr || !/^\d{1,3}$/.test(prefixText)) return null;
  const prefix = Number(prefixText);
  if (prefix > addr.bits) return null;
  return { ...addr, prefix };
}

/** Parses dotted-quad IPv4 or IPv6 (`::` compression, embedded IPv4, optional %zone). */
function parseAddress(input: string): Addr | null {
  const value = input.trim();
  if (!value) return null;

  if (!value.includes(":")) return parseIpv4(value);

  const splitAt = value.indexOf("%");
  const body = splitAt === -1 ? value : value.slice(0, splitAt);
  if (splitAt !== -1 && splitAt === value.length - 1) return null;
  if (!body || !/^[0-9a-fA-F:.]+$/.test(body)) return null;

  const halves = body.split("::");
  if (halves.length > 2) return null;

  const head = halves[0] ? expandGroups(halves[0], false) : [];
  if (!head) return null;

  if (halves.length === 2) {
    const tail = halves[1] ? expandGroups(halves[1], true) : [];
    if (!tail) return null;
    const fill = 8 - head.length - tail.length;
    if (fill < 0) return null;
    return groupsToAddr([...head, ...new Array<number>(fill).fill(0), ...tail]);
  }

  const only = expandGroups(body, true);
  if (!only || only.length !== 8) return null;
  return groupsToAddr(only);
}

/** Splits a colon-delimited IPv6 segment into 16-bit groups, allowing a trailing embedded IPv4. */
function expandGroups(segment: string, allowEmbeddedV4: boolean): number[] | null {
  let raw = segment.split(":");
  if (raw.some((g) => g.includes("."))) {
    if (!allowEmbeddedV4) return null;
    const last = raw[raw.length - 1];
    if (!last) return null;
    const v4 = parseIpv4(last);
    if (!v4) return null;
    const hi = ((v4.bytes[0] ?? 0) << 8) | (v4.bytes[1] ?? 0);
    const lo = ((v4.bytes[2] ?? 0) << 8) | (v4.bytes[3] ?? 0);
    raw = [...raw.slice(0, -1), hi.toString(16), lo.toString(16)];
  }
  const out: number[] = [];
  for (const g of raw) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return out;
}

function groupsToAddr(groups: number[]): Addr {
  const bytes = new Uint8Array(16);
  groups.forEach((g, i) => {
    bytes[i * 2] = (g >> 8) & 0xff;
    bytes[i * 2 + 1] = g & 0xff;
  });
  return { bytes, bits: 128 };
}

function parseIpv4(value: string): Addr | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const part = parts[i] ?? "";
    // Strict: no leading zeros, so `010.1.1.1` is rejected rather than read as
    // octal by some resolvers and decimal by others.
    if (!/^(0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])$/.test(part)) return null;
    bytes[i] = Number(part);
  }
  return { bytes, bits: 32 };
}

/**
 * Folds IPv4-mapped IPv6 (`::ffff:a.b.c.d`) down to IPv4 so a proxy declared as
 * `::ffff:127.0.0.0/104` matches the same peer as `127.0.0.0/8`: node reports
 * the peer differently depending on whether the listener is dual-stack.
 */
function normalize(addr: Addr | null): Addr | null {
  if (!addr || addr.bits !== 128) return addr;
  const b = addr.bytes;
  for (let i = 0; i < 10; i++) {
    if ((b[i] ?? 0) !== 0) return addr;
  }
  const mapped = (b[10] ?? 0) === 0xff && (b[11] ?? 0) === 0xff;
  if (mapped) return { bytes: new Uint8Array([b[12] ?? 0, b[13] ?? 0, b[14] ?? 0, b[15] ?? 0]), bits: 32 };
  // `::` (unspecified) has no IPv4 meaning; leave it alone.
  return addr;
}

function isTrustedProxy(ip: string): boolean {
  const probe = normalize(parseAddress(ip));
  if (!probe) return false;
  for (const entry of trustedProxies()) {
    if (entry.prefix === 0) return true;
    if (entry.bytes.length !== probe.bytes.length) continue;
    if (prefixMatch(probe.bytes, entry.bytes, entry.prefix)) return true;
  }
  return false;
}

function prefixMatch(a: Uint8Array, b: Uint8Array, prefix: number): boolean {
  const full = Math.floor(prefix / 8);
  const extra = prefix % 8;
  for (let i = 0; i < full; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return false;
  }
  if (extra === 0) return true;
  const mask = (0xff << (8 - extra)) & 0xff;
  return ((a[full] ?? 0) & mask) === ((b[full] ?? 0) & mask);
}

/** Remote address from the underlying node socket, when the adapter exposes it. */
function getSocketAddress(c: Context): string | null {
  try {
    const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
    const raw = incoming?.socket?.remoteAddress ?? null;
    return raw ? raw.replace(/^\[|\]$/g, "") : null;
  } catch {
    return null;
  }
}
