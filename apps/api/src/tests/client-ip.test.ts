import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { getClientIp } from "../lib/client-ip.js";
import { env } from "../env.js";

/**
 * getClientIp feeds the rate-limit key (`peer:${ip}` in
 * middleware/rate-limit.ts), every audit row's `ipAddress`, and the source-IP
 * pin on SSH CA certificates. A wrong answer here is not cosmetic.
 */

function makeApp() {
  const app = new Hono();
  app.get("/whoami", (c) => c.text(getClientIp(c)));
  return app;
}

/**
 * Ask the app what it thinks the caller is. `peer` stands in for the TCP socket
 * peer address that @hono/node-server exposes as env.incoming.socket.
 */
async function ask(opts: { peer?: string; xff?: string; realIp?: string }): Promise<string> {
  const headers = new Headers();
  if (opts.xff !== undefined) headers.set("x-forwarded-for", opts.xff);
  if (opts.realIp !== undefined) headers.set("x-real-ip", opts.realIp);
  const req = new Request("http://localhost/whoami", { headers });
  // @hono/node-server exposes the peer as env.incoming.socket.remoteAddress;
  // it must be passed as fetch's second argument, which is what becomes c.env.
  const res = await makeApp().fetch(req, { incoming: opts.peer ? { socket: { remoteAddress: opts.peer } } : undefined });
  return res.text();
}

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

describe("getClientIp without a trusted proxy", () => {
  beforeEach(() => {
    env.TRUST_PROXY = false;
  });

  it("ignores X-Forwarded-For entirely", async () => {
    expect(await ask({ peer: "203.0.113.7", xff: "1.2.3.4" })).toBe("203.0.113.7");
  });

  it("ignores X-Real-IP too", async () => {
    expect(await ask({ peer: "203.0.113.7", realIp: "1.2.3.4" })).toBe("203.0.113.7");
  });

  it("falls back to unknown with no socket address", async () => {
    expect(await ask({ xff: "1.2.3.4" })).toBe("unknown");
  });
});

describe("getClientIp with the shipped single-hop config", () => {
  beforeEach(() => {
    env.TRUST_PROXY = true;
    env.TRUSTED_PROXY_CIDRS = "";
  });

  it("takes the RIGHTMOST XFF entry, not the client-supplied first one", async () => {
    // The whole point: `$proxy_add_x_forwarded_for` appends, so the attacker's
    // forged value is the LEFT one and nginx's truthful value is the RIGHT one.
    expect(await ask({ peer: "203.0.113.7", xff: "1.2.3.4" })).toBe("1.2.3.4");
    expect(await ask({ peer: "203.0.113.7", xff: "1.2.3.4, 203.0.113.7" })).toBe("203.0.113.7");
  });

  it("gives the real client when a client forges a prefix", async () => {
    // client 198.51.100.9 sends `X-Forwarded-For: 8.8.8.8`; nginx appends the peer.
    expect(await ask({ peer: "198.51.100.9", xff: "8.8.8.8, 198.51.100.9" })).toBe("198.51.100.9");
  });

  it("reports a distinct key per real client even when they all forge", async () => {
    const a = await ask({ peer: "198.51.100.1", xff: "1.1.1.1, 198.51.100.1" });
    const b = await ask({ peer: "198.51.100.2", xff: "1.1.1.1, 198.51.100.2" });
    expect([a, b]).toEqual(["198.51.100.1", "198.51.100.2"]);
  });

  it("uses X-Real-IP when no XFF is present", async () => {
    expect(await ask({ peer: "203.0.113.7", realIp: "198.51.100.5" })).toBe("198.51.100.5");
  });

  it("falls back to the socket address when the headers are junk", async () => {
    expect(await ask({ peer: "203.0.113.7", xff: "not-an-ip" })).toBe("203.0.113.7");
    expect(await ask({ peer: "203.0.113.7", xff: "unknown, ,  " })).toBe("203.0.113.7");
    expect(await ask({ peer: "203.0.113.7", realIp: "../../etc/passwd" })).toBe("203.0.113.7");
  });

  it("never returns an empty string", async () => {
    expect(await ask({ xff: "garbage" })).toBe("unknown");
  });

  it("accepts IPv6 from the socket and from XFF", async () => {
    expect(await ask({ peer: "2001:db8::42" })).toBe("2001:db8::42");
    expect(await ask({ peer: "::1", xff: "2001:db8:0:0:0:0:0:42, ::1" })).toBe("::1");
    // IPv4-mapped IPv6 is folded to IPv4, and the result is canonical (lowercase,
    // zero-compressed) rather than the caller's own spelling: the return value is
    // the rate-limit key, so re-spelling one address must not mint a new bucket.
    expect(await ask({ peer: "::ffff:203.0.113.7" })).toBe("203.0.113.7");
  });
});

describe("getClientIp with declared proxy ranges", () => {
  beforeEach(() => {
    env.TRUST_PROXY = true;
  });

  it("peels a trusted rightmost hop and reports the client behind it", async () => {
    env.TRUSTED_PROXY_CIDRS = "10.0.0.0/8";
    // client -> nginx(10.1.2.3) -> app: chain is `<client>, 10.1.2.3`
    expect(await ask({ peer: "10.1.2.3", xff: "198.51.100.9, 10.1.2.3" })).toBe("198.51.100.9");
  });

  it("peels multiple trusted hops", async () => {
    env.TRUSTED_PROXY_CIDRS = "10.0.0.0/8, 172.16.0.0/12";
    expect(await ask({ peer: "10.1.2.3", xff: "198.51.100.9, 172.20.5.6, 10.1.2.3" })).toBe("198.51.100.9");
  });

  it("stops at the first untrusted hop rather than trusting a forged prefix", async () => {
    env.TRUSTED_PROXY_CIDRS = "10.0.0.0/8";
    // The untrusted 198.51.100.9 is the boundary; 203.0.113.1 beyond it is the
    // untrusted client's own invention and must not win.
    expect(await ask({ peer: "10.1.2.3", xff: "203.0.113.1, 198.51.100.9, 10.1.2.3" })).toBe("198.51.100.9");
  });

  it("reports the socket peer when every XFF hop is trusted", async () => {
    env.TRUSTED_PROXY_CIDRS = "10.0.0.0/8";
    expect(await ask({ peer: "10.1.2.3", xff: "10.9.9.9, 10.1.2.3" })).toBe("10.1.2.3");
  });

  it("matches bare IPs as /32 and honours non-byte boundaries", async () => {
    env.TRUSTED_PROXY_CIDRS = "10.1.2.3, 192.168.0.0/20";
    expect(await ask({ peer: "10.1.2.3", xff: "198.51.100.9, 10.1.2.3" })).toBe("198.51.100.9");
    expect(await ask({ peer: "10.1.2.4", xff: "198.51.100.9, 10.1.2.4" })).toBe("10.1.2.4");
    expect(await ask({ peer: "192.168.15.250", xff: "198.51.100.9, 192.168.15.250" })).toBe("198.51.100.9");
    expect(await ask({ peer: "192.168.16.1", xff: "198.51.100.9, 192.168.16.1" })).toBe("192.168.16.1");
  });

  it("compares IPv4-mapped IPv6 peers against IPv4 ranges", async () => {
    env.TRUSTED_PROXY_CIDRS = "127.0.0.0/8";
    // A dual-stack node listener reports the loopback peer as ::ffff:127.0.0.1.
    expect(await ask({ peer: "::ffff:127.0.0.1", xff: "198.51.100.9, 127.0.0.1" })).toBe("198.51.100.9");
  });

  it("matches IPv6 ranges", async () => {
    env.TRUSTED_PROXY_CIDRS = "2001:db8::/32";
    expect(await ask({ peer: "2001:db8:99::1", xff: "198.51.100.9, 2001:db8:99::1" })).toBe("198.51.100.9");
    expect(await ask({ peer: "2001:db9::1", xff: "198.51.100.9, 2001:db9::1" })).toBe("2001:db9::1");
  });

  it("ignores malformed CIDR entries without throwing", async () => {
    env.TRUSTED_PROXY_CIDRS = "not-a-cidr, 10.0.0.0/99, 10.1.2.3/33, ";
    // All entries dropped: behaves like the single-hop default (rightmost wins).
    expect(await ask({ peer: "10.1.2.3", xff: "198.51.100.9, 10.1.2.3" })).toBe("10.1.2.3");
  });

  it("refuses to trust a chain when the socket peer is not a declared proxy", async () => {
    env.TRUSTED_PROXY_CIDRS = "10.0.0.0/8";
    // Attaching directly (peer outside every declared range) means nothing
    // wrote that header chain, so it cannot yield an attributable client.
    expect(await ask({ peer: "203.0.113.66", xff: "198.51.100.9, 10.1.2.3" })).toBe("203.0.113.66");
  });

  it("reports the socket peer, never a chain value, when 0.0.0.0/0 trusts everything", async () => {
    env.TRUSTED_PROXY_CIDRS = "0.0.0.0/0";
    // Footgun config, defined behaviour: every chain entry is trusted, so none
    // of them is attributable to a client and the socket peer is all we have.
    expect(await ask({ peer: "10.1.2.3", xff: "198.51.100.9, 10.1.2.3" })).toBe("10.1.2.3");
  });

  it("re-reads the setting when it changes", async () => {
    env.TRUSTED_PROXY_CIDRS = "";
    expect(await ask({ peer: "10.1.2.3", xff: "198.51.100.9, 10.1.2.3" })).toBe("10.1.2.3");
    env.TRUSTED_PROXY_CIDRS = "10.0.0.0/8";
    expect(await ask({ peer: "10.1.2.3", xff: "198.51.100.9, 10.1.2.3" })).toBe("198.51.100.9");
  });
});
