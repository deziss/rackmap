import { describe, it, expect, afterEach } from "vitest";
import {
  OutboundBlockedError,
  assertDiscoveryRangeAllowed,
  checkDiscoveryAddressAllowed,
  getDiscoveryPolicy,
  resetDiscoveryPolicyCacheForTests,
  type DiscoveryPolicy,
} from "../lib/outbound-http.js";
import { parseCidrStrict } from "../lib/cidr.js";
import { env } from "../env.js";

/**
 * What this install is allowed to send TCP SYNs to.
 *
 * This is the guard that stands between "an admin clicked Scan" and a network
 * write against somebody else's equipment, including the cloud metadata
 * endpoint that every SSRF guide starts with. So the matrix is written as
 * attacks first: the interesting assertions are the refusals, and in particular
 * the refusals that an ALLOWLIST cannot turn off.
 *
 * Policies are constructed directly rather than through DISCOVERY_ALLOWED_CIDRS
 * because the env var is read once and memoised; the production parse is covered
 * separately by the cache-reset cases at the bottom.
 */

const policy = (allowRanges: DiscoveryPolicy["allowRanges"]): DiscoveryPolicy => ({ allowRanges });
const range = (raw: string) => {
  const c = parseCidrStrict(raw);
  return { raw, cidr: { network: c.network, prefix: c.prefix, family: c.family } };
};
/**
 * An allowlist entry the SCANNER's parser would refuse, which the ALLOWLIST
 * parser accepts: the allowlist is permissive about broad ranges (an operator
 * may legitimately list fd00::/8 as "my ULA"), and the strictness belongs to
 * the scan range instead. Built by hand so the test can express that split.
 */
const loose = (raw: string, network: string, prefix: number, family: 4 | 6) => ({
  raw,
  cidr: { network, prefix, family },
});
const ALLOW_10_16 = policy([range("10.0.0.0/8")]);
const ALLOW_NOTHING = policy([]);

const shippedAllowlist = env.DISCOVERY_ALLOWED_CIDRS;

afterEach(() => {
  env.DISCOVERY_ALLOWED_CIDRS = shippedAllowlist;
  resetDiscoveryPolicyCacheForTests();
});

describe("discovery address policy", () => {
  it("refuses cloud metadata space even when it is explicitly allowlisted", () => {
    // The point of this suite: no operator configuration opens these.
    const hostile = policy([range("169.254.0.0/16"), range("169.254.169.0/24")]);
    for (const p of [hostile, ALLOW_NOTHING]) {
      expect(checkDiscoveryAddressAllowed("169.254.169.254", p).allowed).toBe(false);
    }
    const d = checkDiscoveryAddressAllowed("169.254.169.254", hostile);
    expect(d.reason).toMatch(/link-local|metadata/i);

    // And the IPv6 IMDSP address, which is not covered by any v4 rule — listed
    // here inside the broadest ULA range an operator could write.
    expect(
      checkDiscoveryAddressAllowed("fd00:ec2::254", policy([loose("fd00::/8", "fd00::", 8, 6)])).allowed,
    ).toBe(false);
  });

  it("refuses the whole link-local, multicast and reserved neighbourhood", () => {
    const always = policy([
      loose("169.254.0.0/16", "169.254.0.0", 16, 4),
      loose("224.0.0.0/4", "224.0.0.0", 4, 4),
      loose("240.0.0.0/4", "240.0.0.0", 4, 4),
      loose("0.0.0.0/8", "0.0.0.0", 8, 4),
      loose("fe80::/10", "fe80::", 10, 6),
      loose("ff00::/8", "ff00::", 8, 6),
    ]);
    for (const addr of [
      "169.254.1.1",
      "0.0.0.0",
      "224.0.0.5",
      "255.255.255.255",
      "fe80::1",
      "ff02::2",
      "::",
    ]) {
      expect(checkDiscoveryAddressAllowed(addr, always), addr).toMatchObject({ allowed: false });
    }
  });

  it("sees through IPv4 embedded in IPv6", () => {
    // ::ffff:169.254.169.254 is the metadata endpoint wearing a v6 coat.
    expect(checkDiscoveryAddressAllowed("::ffff:169.254.169.254", ALLOW_NOTHING).allowed).toBe(false);
    expect(checkDiscoveryAddressAllowed("::ffff:127.0.0.1", ALLOW_NOTHING).allowed).toBe(true); // loopback, private
  });

  it("with no allowlist configured, scans private space only", () => {
    expect(checkDiscoveryAddressAllowed("10.0.5.7", ALLOW_NOTHING).allowed).toBe(true);
    expect(checkDiscoveryAddressAllowed("192.168.1.1", ALLOW_NOTHING).allowed).toBe(true);
    expect(checkDiscoveryAddressAllowed("172.16.5.5", ALLOW_NOTHING).allowed).toBe(true);
    expect(checkDiscoveryAddressAllowed("fd00:1234::5", ALLOW_NOTHING).allowed).toBe(true);

    const pub = checkDiscoveryAddressAllowed("8.8.8.8", ALLOW_NOTHING);
    expect(pub.allowed).toBe(false);
    expect(pub.reason).toMatch(/DISCOVERY_ALLOWED_CIDRS/);
    expect(checkDiscoveryAddressAllowed("1.1.1.1", ALLOW_NOTHING).allowed).toBe(false);
  });

  it("with an allowlist, refuses anything outside it — including private space", () => {
    // "The operator named the ranges they own": 192.168/16 is private but NOT
    // listed here, so it is refused. Being internal is not the same as being yours.
    expect(checkDiscoveryAddressAllowed("10.20.30.40", ALLOW_10_16).allowed).toBe(true);
    const d = checkDiscoveryAddressAllowed("192.168.1.1", ALLOW_10_16);
    expect(d.allowed).toBe(false);
    expect(d.reason).toMatch(/10\.0\.0\.0\/8/);
    expect(checkDiscoveryAddressAllowed("8.8.8.8", ALLOW_10_16).allowed).toBe(false);
  });

  it("lets an allowlist extend into public space the operator declared theirs", () => {
    const p = policy([range("203.0.113.0/24")]);
    expect(checkDiscoveryAddressAllowed("203.0.113.7", p).allowed).toBe(true);
    expect(checkDiscoveryAddressAllowed("203.0.114.7", p).allowed).toBe(false);
  });

  it("refuses non-addresses instead of guessing", () => {
    for (const bad of ["", "localhost", "10.0.5", "http://10.0.5.1/", "10.0.5.1:22"]) {
      expect(checkDiscoveryAddressAllowed(bad, ALLOW_NOTHING).allowed, bad).toBe(false);
    }
  });

  it("normalises case and brackets in v6 before deciding", () => {
    expect(checkDiscoveryAddressAllowed("FD00:1234::5", ALLOW_NOTHING).allowed).toBe(true);
    expect(checkDiscoveryAddressAllowed("[fd00:1234::5]", ALLOW_NOTHING).allowed).toBe(true);
  });
});

describe("discovery range policy", () => {
  it("normalises the range and returns the canonical form", () => {
    const c = parseCidrStrict("10.0.5.7/24");
    expect(assertDiscoveryRangeAllowed(c, ALLOW_NOTHING)).toBe("10.0.5.0/24");
  });

  it("refuses a range that merely OVERLAPS metadata space", () => {
    // Not "we skipped those addresses": the whole /16 request is refused, so an
    // operator cannot get 65k individually-refused probes and a green scan row.
    expect(() => assertDiscoveryRangeAllowed(parseCidrStrict("169.254.0.0/16"), ALLOW_NOTHING)).toThrow(OutboundBlockedError);
    expect(() => assertDiscoveryRangeAllowed(parseCidrStrict("169.254.169.0/24"), ALLOW_NOTHING)).toThrow(/never scanned/);
    // A wide range that happens to contain it is refused too.
    expect(() => assertDiscoveryRangeAllowed(parseCidrStrict("128.0.0.0/1"), ALLOW_NOTHING)).toThrow(OutboundBlockedError);
    expect(() =>
      assertDiscoveryRangeAllowed(parseCidrStrict("169.254.169.0/24"), policy([range("169.254.0.0/16")])),
    ).toThrow(OutboundBlockedError);
  });

  it("refuses a v6 range overlapping the IMDSP address", () => {
    // The scanner's own parser already refuses any IPv6 prefix shorter than /64,
    // so the broadest scan range possible is a /64 — which means the only v6
    // ranges that can reach fd00:ec2::254 are that /64 and its sub-ranges.
    expect(() => assertDiscoveryRangeAllowed(parseCidrStrict("fd00:ec2::/64"), ALLOW_NOTHING)).toThrow(OutboundBlockedError);
    expect(() => assertDiscoveryRangeAllowed(parseCidrStrict("fd00:ec2::/65"), ALLOW_NOTHING)).toThrow(/never scanned/);
    expect(assertDiscoveryRangeAllowed(parseCidrStrict("fd00:1234::/64"), ALLOW_NOTHING)).toBe("fd00:1234::/64");
  });

  it("refuses a public range unless it is inside the allowlist", () => {
    expect(() => assertDiscoveryRangeAllowed(parseCidrStrict("203.0.113.0/24"), ALLOW_NOTHING)).toThrow(
      /DISCOVERY_ALLOWED_CIDRS/,
    );
    expect(assertDiscoveryRangeAllowed(parseCidrStrict("203.0.113.0/24"), policy([range("203.0.113.0/24")])))
      .toBe("203.0.113.0/24");
    // Inside a listed /8, a smaller range is fine.
    expect(assertDiscoveryRangeAllowed(parseCidrStrict("10.9.9.0/24"), ALLOW_10_16)).toBe("10.9.9.0/24");
    // And private space NOT named by an allowlist is refused (allowlist = the set
    // of ranges the operator declared theirs).
    expect(() => assertDiscoveryRangeAllowed(parseCidrStrict("192.168.0.0/24"), ALLOW_10_16)).toThrow(OutboundBlockedError);
  });

  it("treats a partially-listed supernet as not covering the range", () => {
    // 10.0.0.0/9 does not contain 10.128.0.0/9's addresses; only containment counts.
    const p = policy([range("10.0.0.0/9")]);
    expect(() => assertDiscoveryRangeAllowed(parseCidrStrict("10.128.0.0/9"), p)).toThrow(OutboundBlockedError);
    expect(checkDiscoveryAddressAllowed("10.128.0.1", p).allowed).toBe(false);
  });
});

describe("DISCOVERY_ALLOWED_CIDRS parsing", () => {
  it("reads the env var once and tolerates junk", () => {
    env.DISCOVERY_ALLOWED_CIDRS = " 10.30.0.0/16 , bogus-entry , 203.0.113.0/24 ,, ";
    resetDiscoveryPolicyCacheForTests();
    const p = getDiscoveryPolicy();
    expect(p.allowRanges.map((r) => r.raw)).toEqual(["10.30.0.0/16", "bogus-entry", "203.0.113.0/24"]);
    expect(checkDiscoveryAddressAllowed("10.30.5.5", p).allowed).toBe(true);
    expect(checkDiscoveryAddressAllowed("10.31.5.5", p).allowed).toBe(false);
    // A malformed entry allows nothing rather than allowing everything.
    expect(checkDiscoveryAddressAllowed("8.8.8.8", p).allowed).toBe(false);
  });

  it("normalises host bits in allowlist entries", () => {
    env.DISCOVERY_ALLOWED_CIDRS = "10.0.5.7/24";
    resetDiscoveryPolicyCacheForTests();
    const p = getDiscoveryPolicy();
    // Somebody writing "10.0.5.7/24" means the /24, so the whole /24 must match.
    expect(checkDiscoveryAddressAllowed("10.0.5.1", p).allowed).toBe(true);
    expect(checkDiscoveryAddressAllowed("10.0.5.254", p).allowed).toBe(true);
    expect(checkDiscoveryAddressAllowed("10.0.6.1", p).allowed).toBe(false);
  });

  it("never lets an allowlisted address reach metadata space", () => {
    env.DISCOVERY_ALLOWED_CIDRS = "169.254.0.0/16";
    resetDiscoveryPolicyCacheForTests();
    const p = getDiscoveryPolicy();
    expect(checkDiscoveryAddressAllowed("169.254.169.254", p).allowed).toBe(false);
    expect(() => assertDiscoveryRangeAllowed(parseCidrStrict("169.254.169.0/24"), p)).toThrow(OutboundBlockedError);
  });
});
