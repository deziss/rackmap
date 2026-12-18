import { describe, it, expect } from "vitest";
import {
  CidrError,
  addressToBigInt,
  cidrContainsAddress,
  cidrsOverlap,
  enumerateAddresses,
  normalizeAddress,
  parseCidr,
  parseCidrStrict,
  probeCount,
} from "../lib/cidr.js";

/**
 * Range arithmetic for the scanner.
 *
 * This code decides which addresses a scan touches, so it is tested as arithmetic
 * rather than as plumbing: what a CIDR means, which addresses get enumerated, and
 * what gets refused. The interesting failures are the quiet ones — a scanner that
 * quietly probes the network address, or that accepts "10.0.5.7/24" and scans a
 * /32, or that turns an IPv6 range into 2^128 array entries.
 */
describe("lib/cidr", () => {
  it("parses a v4 network and normalises host bits away", () => {
    const c = parseCidrStrict("10.0.5.7/24");
    expect(c.network).toBe("10.0.5.0");
    expect(c.canonical).toBe("10.0.5.0/24");
    expect(c.count).toBe(256n);
    expect(c.family).toBe(4);
  });

  it("requires a prefix: a bare address is not a scan range", () => {
    expect(parseCidr("10.0.5.0")).toBeNull();
    expect(() => parseCidrStrict("10.0.5.0")).toThrow(CidrError);
    expect(() => parseCidrStrict("10.0.5.0/24/8")).toThrow(CidrError);
    expect(() => parseCidrStrict("10.0.5.0/33")).toThrow(CidrError);
    expect(() => parseCidrStrict("")).toThrow(CidrError);
  });

  it("refuses an IPv6 prefix too small to be a network", () => {
    // Enumerating a /0 IPv6 range is not a scan, it is a bug report.
    expect(() => parseCidrStrict("fd00::/8")).toThrow(CidrError);
    const c = parseCidrStrict("fd00:5::/64");
    expect(c.family).toBe(6);
    expect(c.network).toBe("fd00:5::");
    expect(c.count > 0n).toBe(true);
  });

  it("enumerates usable v4 hosts only", () => {
    const hosts = enumerateAddresses(parseCidrStrict("192.168.9.0/29"));
    expect(hosts).toEqual([
      "192.168.9.1",
      "192.168.9.2",
      "192.168.9.3",
      "192.168.9.4",
      "192.168.9.5",
      "192.168.9.6",
    ]);
    expect(probeCount(parseCidrStrict("192.168.9.0/29"), [22, 443])).toBe(12);
  });

  it("keeps both addresses of a /31 and the single address of a /32", () => {
    expect(enumerateAddresses(parseCidrStrict("10.0.0.0/31"))).toEqual(["10.0.0.0", "10.0.0.1"]);
    expect(enumerateAddresses(parseCidrStrict("127.0.0.1/32"))).toEqual(["127.0.0.1"]);
    expect(probeCount(parseCidrStrict("127.0.0.1/32"), [22])).toBe(1);
  });

  it("bounds enumeration by the limit, without building the whole range", () => {
    const c = parseCidrStrict("10.0.0.0/16");
    expect(c.count).toBe(65536n);
    expect(enumerateAddresses(c, 10)).toHaveLength(10);
  });

  it("enumerates v6 hosts and drops the subnet-router anycast address", () => {
    const hosts = enumerateAddresses(parseCidrStrict("fd00:1234::/126"));
    expect(hosts[0]).toBe("fd00:1234::1");
    expect(hosts).toHaveLength(3);
  });

  it("contains and overlaps ranges", () => {
    expect(cidrContainsAddress(parseCidrStrict("10.0.5.0/24"), "10.0.5.200")).toBe(true);
    expect(cidrContainsAddress(parseCidrStrict("10.0.5.0/24"), "10.0.6.1")).toBe(false);
    expect(cidrsOverlap(parseCidrStrict("169.254.169.0/24"), parseCidrStrict("169.254.0.0/16"))).toBe(true);
    expect(cidrsOverlap(parseCidrStrict("10.0.0.0/8"), parseCidrStrict("172.16.0.0/12"))).toBe(false);
  });

  it("normalises IPv6 text so dedup keys agree", () => {
    expect(normalizeAddress("FD00:0000:0000:0000:0000:0000:0000:0001")).toBe("fd00::1");
    expect(normalizeAddress("fd00::1")).toBe("fd00::1");
    expect(normalizeAddress("127.0.0.1")).toBe("127.0.0.1");
    expect(() => normalizeAddress("not-an-ip")).toThrow(CidrError);
  });

  it("converts v4 addresses to numbers big-endian", () => {
    expect(addressToBigInt("0.0.0.1")).toBe(1n);
    expect(addressToBigInt("255.255.255.255")).toBe(4294967295n);
    expect(() => addressToBigInt("10.0.5")).toThrow(CidrError);
  });
});
