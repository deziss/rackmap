import { describe, it, expect, afterEach } from "vitest";
import {
  checkOutboundUrl,
  getOutboundPolicy,
  type OutboundPolicy,
  OutboundBlockedError,
  resetNetBoxPolicyCacheForTests,
  setOutboundPolicyForTests,
} from "../lib/outbound-http.js";

/**
 * The `netbox` outbound rule (T3-A), asserted the way the `bmc` rule is: rules
 * are checked against explicit policy objects — which is exactly what
 * checkOutboundUrl receives in production — plus one test of the shipped,
 * env-derived default (NETBOX_ALLOWED_CIDRS unset).
 */

const policyWith = (entries: string, extra: Partial<OutboundPolicy> = {}): OutboundPolicy => ({
  allowPrivate: false,
  allowHttp: false,
  allowlist: entries.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean),
  tlsVerify: true,
  ...extra,
});

afterEach(() => {
  setOutboundPolicyForTests(null);
});

describe("netbox rule: allowlist-only, whatever the address class", () => {
  it("ships closed: empty NETBOX_ALLOWED_CIDRS means RackMap contacts nothing", () => {
    const saved = process.env["NETBOX_ALLOWED_CIDRS"];
    delete process.env["NETBOX_ALLOWED_CIDRS"];
    resetNetBoxPolicyCacheForTests();
    let shipped: OutboundPolicy;
    try {
      setOutboundPolicyForTests(null);
      shipped = getOutboundPolicy("netbox");
    } finally {
      if (saved !== undefined) process.env["NETBOX_ALLOWED_CIDRS"] = saved;
      resetNetBoxPolicyCacheForTests();
    }
    expect(shipped.allowlist).toEqual([]);
    expect(shipped.allowPrivate).toBe(false);
    expect(shipped.allowHttp).toBe(false);
    expect(shipped.tlsVerify).toBe(true);
    expect(() => checkOutboundUrl("https://netbox.dc.example.com/api/status/", "netbox", policyWith(""))).toThrow(OutboundBlockedError);
  });

  it("refuses a private NetBox that is not allowlisted (no allow-private escape)", () => {
    const p = policyWith("10.30.0.0/24");
    expect(() => checkOutboundUrl("https://10.20.0.5/api/status/", "netbox", p)).toThrow(/NETBOX_ALLOWED_CIDRS/);
    expect(() => checkOutboundUrl("https://127.0.0.1/api/status/", "netbox", p)).toThrow(OutboundBlockedError);
  });

  it("accepts a CIDR-covered, IP-exact or hostname-exact target over https", () => {
    const p = policyWith("10.30.0.0/24, 192.168.5.9, netbox.corp.example.com");
    expect(checkOutboundUrl("https://10.30.0.7/api/status/", "netbox", p).allowlisted).toBe(false);
    expect(checkOutboundUrl("https://192.168.5.9/api/status/", "netbox", p)).toBeTruthy();
    expect(checkOutboundUrl("https://netbox.corp.example.com/api/status/", "netbox", p).allowlisted).toBe(true);
  });

  it("refuses plain http even for an allowlisted host, unless NETBOX_ALLOW_HTTP opted in", () => {
    const p = policyWith("netbox.lab.local");
    let msg = "";
    try {
      checkOutboundUrl("http://netbox.lab.local/api/status/", "netbox", p);
    } catch (err) {
      msg = (err as Error).message;
    }
    expect(msg).toMatch(/must use https/);
    const lab = policyWith("netbox.lab.local", { allowHttp: true });
    expect(checkOutboundUrl("http://netbox.lab.local/api/status/", "netbox", lab)).toBeTruthy();
  });

  it("metadata / link-local / reserved targets are refused EVEN IF allowlisted", () => {
    const p = policyWith("169.254.0.0/16, 169.254.169.254, fd00:ec2::254, 0.0.0.0/8, 224.0.0.0/4");
    for (const url of [
      "https://169.254.169.254/api/status/",
      "https://[fd00:ec2::254]/api/status/",
      "https://0.0.0.8/api/status/",
      "https://224.0.0.5/api/status/",
    ]) {
      expect(() => checkOutboundUrl(url, "netbox", p), url).toThrow(/always refused|not on NETBOX_ALLOWED_CIDRS/i);
    }
  });

  it("refuses embedded-credential and non-http(s) URLs before anything else", () => {
    const p = policyWith("netbox.corp.example.com");
    expect(() => checkOutboundUrl("https://admin:pw@netbox.corp.example.com/api/status/", "netbox", p)).toThrow(/Credentials in the URL/);
    expect(() => checkOutboundUrl("file:///etc/passwd", "netbox", p)).toThrow(OutboundBlockedError);
    expect(() => checkOutboundUrl("javascript:alert(1)", "netbox", p)).toThrow(OutboundBlockedError);
  });

  it("suffix allowlisting works, and a refusal never echoes the target URL back", () => {
    const p = policyWith("*.cmdb.corp.example.com");
    expect(checkOutboundUrl("https://db01.cmdb.corp.example.com/api/status/", "netbox", p).allowlisted).toBe(true);
    let message = "";
    try {
      checkOutboundUrl("https://secret-host.internal.example/api/status/", "netbox", policyWith("10.30.0.0/24"));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/NETBOX_ALLOWED_CIDRS/);
    expect(message).not.toMatch(/secret-host\.internal\.example/);
  });
});
