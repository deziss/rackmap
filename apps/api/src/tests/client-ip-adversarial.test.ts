import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { getClientIp } from "../lib/client-ip.js";
import { env } from "../env.js";

/**
 * Adversarial companion to client-ip.test.ts. That file checks the intended
 * behaviour; this one checks the function cannot be walked off it: malformed,
 * hostile and merely-unusual addresses must never crash it, never be echoed
 * back verbatim, and never let a caller pick the identity it is keyed on.
 */
const hostile: Array<[string, string]> = [
  ["empty", ""], ["space", " "], ["3-octet", "1.2.3"], ["5-octet", "1.2.3.4.5"],
  ["leading-zero", "01.02.03.04"], ["big-octet", "1.2.3.0256"], ["negative", "-1.2.3.4"],
  ["256", "256.1.1.1"], ["trailing-dot", "1.2.3."], ["leading-dot", ".1.2.3"],
  ["double-dot", "1..2.3"], ["zone-id", "fe80::1%eth0"], ["upper-hex", "FE80::1"],
  ["v4-mapped", "::ffff:127.0.0.1"], ["v4-mapped-bad", "::ffff:127.0.0.999"],
  ["3-colons", "2001:db8:::1"], ["four-colons", "::::"], ["trail-space", "1.2.3.4 "],
  ["lead-space", " 1.2.3.4"], ["with-port", "1.2.3.4:8080"], ["bracketed", "[1.2.3.4]"],
  ["hex-octet", "0x7f.0.0.1"], ["v4-with-port", "127.0.0.1:443"], ["huge", "x".repeat(300)],
  ["empty-tail", "1.2.3.4, "], ["empty-head", ", 1.2.3.4"], ["unknown-word", "unknown, 1.2.3.4"],
  ["two-hops", "1.2.3.4, 5.6.7.8"], ["two-v6", "2001:db8::1, 2001:db8::2"],
];

function makeApp() {
  const app = new Hono();
  app.get("/whoami", (c) => c.text(getClientIp(c)));
  return app;
}

async function ask(peer: string | undefined, xff: string): Promise<string> {
  const headers = new Headers();
  headers.set("x-forwarded-for", xff);
  const req = new Request("http://localhost/whoami", { headers });
  const res = await makeApp().fetch(req, {
    incoming: peer ? { socket: { remoteAddress: peer } } : undefined,
  });
  return res.text();
}

/** Shape of anything this function is allowed to return: a canonical address, or "unknown". */
const CANONICAL = /^(?:[0-9]{1,3}(?:\.[0-9]{1,3}){3}|[0-9a-f:]+)$/;

let savedTrustProxy: boolean;
let savedCidrs: string;
beforeEach(() => {
  savedTrustProxy = env.TRUST_PROXY;
  savedCidrs = env.TRUSTED_PROXY_CIDRS;
});
afterEach(() => {
  env.TRUST_PROXY = savedTrustProxy;
  env.TRUSTED_PROXY_CIDRS = savedCidrs;
});

describe.each([false, true])("with TRUST_PROXY=%s", (trustProxy) => {
  it("never crashes and never returns attacker-chosen text", async () => {
    env.TRUST_PROXY = trustProxy;
    for (const cidrs of ["", "10.0.0.0/8", "bogus-entry", "2001:db8::/32", "0.0.0.0/0"]) {
      env.TRUSTED_PROXY_CIDRS = cidrs;
      for (const [name, xff] of hostile) {
        const out = await ask("203.0.113.7", xff).catch((e: unknown) => {
          throw new Error(`threw for ${name} (cidrs=${cidrs}): ${String(e)}`);
        });
        expect(out, `${name} @ cidrs=${cidrs}`).toMatch(CANONICAL);
        expect(out.length, name).toBeLessThanOrEqual(45);
      }
    }
  });

  it("keeps the socket peer when it is not a declared proxy", async () => {
    env.TRUST_PROXY = trustProxy;
    env.TRUSTED_PROXY_CIDRS = "10.0.0.0/8";
    for (const [name, xff] of hostile) {
      expect(await ask("203.0.113.7", xff), name).toBe("203.0.113.7");
    }
  });
});

describe("canonicalisation", () => {
  beforeEach(() => {
    env.TRUST_PROXY = true;
    env.TRUSTED_PROXY_CIDRS = "203.0.113.0/24";
  });

  /**
   * The returned value is the rate-limit key, so different spellings of one host
   * must not produce different keys — otherwise a single client defeats its own
   * throttle by re-spelling its address, the same defeat the leftmost-XFF bug
   * allowed.
   */
  it.each([
    ["FE80::1", "fe80::1"],
    ["2001:0DB8:0000:0000:0000:0000:0000:0001", "2001:db8::1"],
    ["fe80:0000:0000:0000:0000:0000:0000:0001", "fe80::1"],
    ["::FFFF:1.2.3.4", "1.2.3.4"],
    ["0:0:0:0:0:0:0:1", "::1"],
    ["2001:db8:0:1::1", "2001:db8:0:1::1"],
  ]) ("%s normalises to %s", async (input, expected) => {
    expect(await ask("203.0.113.7", input)).toBe(expected);
  });

  it("drops the zone id rather than putting it in a key or log", async () => {
    expect(await ask("203.0.113.7", "fe80::1%eth0")).toBe("fe80::1");
    expect(await ask("203.0.113.7", "fe80::1%")).toBe("203.0.113.7");
  });

  it("does not collapse an address whose only zero run is one group wide", async () => {
    // `::` must stand for >=2 zero groups, else it would misrender the address.
    expect(await ask("203.0.113.7", "2001:db8:0:1:2:3:4:5")).toBe("2001:db8:0:1:2:3:4:5");
  });
});

describe("no socket peer", () => {
  it("reports unknown when TRUST_PROXY is off", async () => {
    env.TRUST_PROXY = false;
    for (const [, xff] of hostile) {
      expect(await ask(undefined, xff)).toBe("unknown");
    }
  });

  it("ignores a chain that does parse, because nothing can vouch for it", async () => {
    // With no socket peer there is no way to tell a real proxy from a client
    // that made the header up, so the chain must not be believed even when
    // every hop is a well-formed address inside a declared range.
    env.TRUST_PROXY = true;
    env.TRUSTED_PROXY_CIDRS = "10.0.0.0/8";
    expect(await ask(undefined, "203.0.113.9")).toBe("unknown");
    expect(await ask(undefined, "1.2.3.4, 10.1.2.3")).toBe("unknown");
    expect(await ask(undefined, "10.1.2.3")).toBe("unknown");
    env.TRUSTED_PROXY_CIDRS = "";
    expect(await ask(undefined, "203.0.113.9")).toBe("unknown");
    // X-Real-IP must not become a back door either.
    const headers = new Headers({ "x-real-ip": "203.0.113.9" });
    const res = await makeApp().fetch(new Request("http://localhost/whoami", { headers }));
    expect(await res.text()).toBe("unknown");
  });

  it("reports unknown for every input when there is no socket peer", async () => {
    env.TRUST_PROXY = true;
    for (const cidrs of ["", "10.0.0.0/8", "0.0.0.0/0"]) {
      env.TRUSTED_PROXY_CIDRS = cidrs;
      for (const [name, xff] of hostile) {
        expect(await ask(undefined, xff), `${name} @ ${cidrs}`).toBe("unknown");
      }
    }
  });
});
