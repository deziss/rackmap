/**
 * CIDR parsing and enumeration for active subnet discovery (T3-C).
 *
 * This module knows NOTHING about whether a range may be scanned — that is
 * `lib/outbound-http.ts` (`checkDiscoveryAddressAllowed` / policy). What lives
 * here is arithmetic only, and it is deliberately strict, because the thing
 * being parsed is an instruction to send TCP packets to a few thousand hosts:
 *
 *  - No bare-address shorthand. `"10.0.5.1"` is not a CIDR; the operator means
 *    either `/32` or they mistyped, and "we guessed /32" is the wrong answer to
 *    a typo that meant `/8`. Prefix is mandatory.
 *  - The network address is normalised. `10.0.5.7/24` means `10.0.5.0/24`, and
 *    `parseCidr` returns the NORMALISED form so the string that lands in the
 *    audit log, in `DiscoveryScan.cidr` and in the duplicate-scan lock key is
 *    always the one that describes the address set, not the typed one.
 *  - Counts are computed before anything is probed, as a `bigint`, so the size
 *    ceiling can refuse a /8 (4.29 billion addresses) without overflowing a
 *    number or building an array to find out.
 *  - Host enumeration skips the two addresses that can never answer: the
 *    network address and the broadcast address (IPv4, prefix ≤ 30). Scanning
 *    10.0.5.255 costs a probe and a firewall log entry to hit nothing.
 */
import net from "node:net";

export interface Cidr {
  /** Normalised network address, e.g. "10.0.5.0" or "fd00::". */
  network: string;
  /** Original prefix length. */
  prefix: number;
  family: 4 | 6;
  /** Number of addresses in the range (2^(bits-prefix)). */
  count: bigint;
  /** Normalised `network/prefix` — the canonical string for storage and audit. */
  canonical: string;
}

/** Largest IPv6 prefix we will enumerate; anything longer is not a network. */
const MIN_IPV6_PREFIX = 64;

/** Throwing variant of `parseCidr`; message is safe to show an operator. */
export function parseCidrStrict(input: string): Cidr {
  const parsed = parseCidr(input);
  if (!parsed) throw new CidrError(`"${input}" is not a valid CIDR. Use address/prefix, e.g. 10.0.5.0/24.`);
  return parsed;
}

export class CidrError extends Error {
  readonly code = "INVALID_CIDR";
  constructor(message: string) {
    super(message);
    this.name = "CidrError";
  }
}

/** Parse `a.b.c.d/n` or `v6::/n`. Strict: prefix required, no host bits assumed. */
export function parseCidr(input: string): Cidr | null {
  const raw = (input ?? "").trim();
  const slash = raw.lastIndexOf("/");
  if (slash <= 0 || slash === raw.length - 1) return null;
  const host = raw.slice(0, slash);
  const prefixText = raw.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixText)) return null;
  const prefix = Number(prefixText);

  if (net.isIPv4(host)) {
    if (prefix > 32) return null;
    const base = ipv4ToBigInt(host);
    const bits = 32n;
    if (prefix < 32 && (base & maskLow(bits - BigInt(prefix))) !== 0n) {
      // Host bits set: normalise rather than refuse. 10.0.5.7/24 is a very
      // common way to write "that /24", and silently scanning a DIFFERENT set
      // than the one recorded would be far worse than normalising it.
      const masked = base & maskHigh(BigInt(prefix), bits);
      return build(masked, prefix, 4, bits);
    }
    return build(base, prefix, 4, bits);
  }

  if (net.isIPv6(host)) {
    // Reject zone ids and any v4-mapped form here: the policy layer refuses
    // those outright, and an operator who types one should hear "not a valid
    // CIDR" at the form rather than after the guard has already said no.
    if (host.includes("%") || host.includes(".")) return null;
    if (prefix > 128 || prefix < MIN_IPV6_PREFIX) return null;
    const bytes = expandIpv6(host);
    if (!bytes) return null;
    const base = bytesToBigInt(bytes);
    const bits = 128n;
    const masked = base & maskHigh(BigInt(prefix), bits);
    return build(masked, prefix, 6, bits);
  }

  return null;
}

function build(base: bigint, prefix: number, family: 4 | 6, bits: bigint): Cidr {
  const count = 2n ** (bits - BigInt(prefix));
  const network = family === 4 ? bigIntToIpv4(base) : bigIntToIpv6(base);
  return { network, prefix, family, count, canonical: `${network}/${prefix}` };
}

/** Inclusive last address of the range as a bigint. */
export function lastAddressOf(c: Cidr): bigint {
  return addressToBigInt(c.network) + c.count - 1n;
}

/** Does `c` contain the whole range of `other`? Used by the allowlist check. */
export function cidrContains(c: Cidr, other: Cidr): boolean {
  if (c.family !== other.family) return false;
  const start = addressToBigInt(c.network);
  const end = start + c.count - 1n;
  const oStart = addressToBigInt(other.network);
  const oEnd = oStart + other.count - 1n;
  return oStart >= start && oEnd <= end;
}

/** Does `c` contain this single address? */
export function cidrContainsAddress(c: Cidr, address: string): boolean {
  const family = net.isIPv4(address) ? 4 : net.isIPv6(address) ? 6 : 0;
  if (!family || family !== c.family) return false;
  const start = addressToBigInt(c.network);
  return addressToBigInt(address) >= start && addressToBigInt(address) < start + c.count;
}

/** Do the two ranges share at least one address? Metadata-refusal uses this. */
export function cidrsOverlap(a: Cidr, b: Cidr): boolean {
  if (a.family !== b.family) return false;
  const aStart = addressToBigInt(a.network);
  const aEnd = aStart + a.count - 1n;
  const bStart = addressToBigInt(b.network);
  const bEnd = bStart + b.count - 1n;
  return aStart <= bEnd && bStart <= aEnd;
}

/**
 * The addresses worth probing, in ascending order.
 *
 * IPv4 with prefix ≤ 30 drops the network and broadcast addresses. A /31 is a
 * point-to-point link and both ends are live; a /32 is a single host.
 *
 * IPv6 drops the subnet-router anycast address (interface id all zeroes) — the
 * equivalent of the network address. `::1` on the scanned prefix is a loopback
 * and refused upstream by the policy, so nothing else needs special-casing.
 *
 * `limit` is a hard stop: the caller has already checked `count`, but this makes
 * it impossible for an accidentally huge range to allocate.
 */
export function enumerateAddresses(c: Cidr, limit = Number.MAX_SAFE_INTEGER): string[] {
  const start = addressToBigInt(c.network);
  const out: string[] = [];
  const skipFirst = c.family === 4 ? c.prefix <= 30 : true;
  const skipLast = c.family === 4 ? c.prefix <= 30 : false;
  const last = c.count - 1n;
  for (let i = 0n; i < c.count; i += 1n) {
    if (BigInt(out.length) >= BigInt(limit)) break;
    if (i === 0n && skipFirst) continue;
    if (skipLast && c.count > 1n && i === last) continue;
    out.push(c.family === 4 ? bigIntToIpv4(start + i) : bigIntToIpv6(start + i));
  }
  return out;
}

/** How many probes this range and port list means, after host-address skipping. */
export function probeCount(c: Cidr, ports: number[]): number {
  const hosts = c.family === 4 && c.prefix <= 30 && c.count > 1n ? Number(c.count - 2n) : Number(c.count);
  return hosts * ports.length;
}

// ─── arithmetic helpers ──────────────────────────────────────────────────────

export function addressToBigInt(address: string): bigint {
  if (net.isIPv4(address)) return ipv4ToBigInt(address);
  const bytes = expandIpv6(address);
  if (!bytes) throw new CidrError(`Not an IP address: ${address}`);
  return bytesToBigInt(bytes);
}

/** Canonical text form for an address or address-in-range (dedup keys). */
export function normalizeAddress(address: string): string {
  const a = address.replace(/^\[|\]$/g, "").trim();
  if (net.isIPv4(a)) return a;
  if (!net.isIPv6(a)) throw new CidrError(`Not an IP address: ${address}`);
  const bytes = expandIpv6(a);
  if (!bytes) throw new CidrError(`Not an IP address: ${address}`);
  return bigIntToIpv6(bytesToBigInt(bytes));
}

function ipv4ToBigInt(address: string): bigint {
  const parts = address.split(".");
  if (parts.length !== 4) throw new CidrError(`Not a valid IPv4 address: ${address}`);
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) throw new CidrError(`Not a valid IPv4 address: ${address}`);
    const n = Number(part);
    if (n > 255) throw new CidrError(`Not a valid IPv4 address: ${address}`);
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function bigIntToIpv4(value: bigint): string {
  const v = value & ((1n << 32n) - 1n);
  return [24n, 16n, 8n, 0n].map((s) => String((v >> s) & 0xffn)).join(".");
}

/** Expand any valid IPv6 literal into 16 bytes (mirrors outbound-http's helper). */
function expandIpv6(input: string): number[] | null {
  let s = input.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  const lastColon = s.lastIndexOf(":");
  const tail = s.slice(lastColon + 1);
  if (tail.includes(".")) {
    if (!net.isIPv4(tail)) return null;
    const p = tail.split(".").map(Number) as [number, number, number, number];
    s = `${s.slice(0, lastColon + 1)}${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 0) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill("0"), ...rest];
  const bytes: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const v = parseInt(g, 16);
    bytes.push(v >> 8, v & 0xff);
  }
  return bytes.length === 16 ? bytes : null;
}

function bytesToBigInt(bytes: number[]): bigint {
  let value = 0n;
  for (const b of bytes) value = (value << 8n) | BigInt(b);
  return value;
}

/** RFC 5952 form: lowercase, longest zero run collapsed to `::`, no leading zeros. */
function bigIntToIpv6(value: bigint): string {
  const v = value & ((1n << 128n) - 1n);
  const groups: number[] = [];
  for (let i = 15; i >= 0; i -= 1) groups.push(Number((v >> BigInt(i * 8)) & 0xffn));
  const words: number[] = [];
  for (let i = 0; i < 8; i += 1) words.push(((groups[i * 2] ?? 0) << 8) | (groups[i * 2 + 1] ?? 0));

  // Longest run of zero words (>=2) wins; ties go to the first run.
  let bestStart = -1;
  let bestLen = 0;
  let runStart = -1;
  for (let i = 0; i <= 8; i += 1) {
    if (i < 8 && words[i] === 0) {
      if (runStart < 0) runStart = i;
      continue;
    }
    const len = i - runStart;
    if (runStart >= 0 && len >= 2 && len > bestLen) {
      bestStart = runStart;
      bestLen = len;
    }
    runStart = -1;
  }
  // NOTE: `map` hands the ELEMENT to the callback, so this formats the word it
  // is given. An earlier version indexed back into `words` with that value and
  // quietly rendered every address as "0::0".
  const text = (word: number) => word.toString(16);
  if (bestStart < 0) return words.map(text).join(":");
  const head = words.slice(0, bestStart).map(text).join(":");
  const tail = words.slice(bestStart + bestLen).map(text).join(":");
  return `${head}::${tail}`;
}

function maskHigh(prefix: bigint, bits: bigint): bigint {
  if (prefix === 0n) return 0n;
  return ((1n << prefix) - 1n) << (bits - prefix);
}

function maskLow(bits: bigint): bigint {
  return (1n << bits) - 1n;
}
