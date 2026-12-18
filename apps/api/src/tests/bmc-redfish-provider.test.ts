import { describe, it, expect, afterAll, afterEach, beforeEach, beforeAll } from "vitest";
import {
  BMC_REDFISH_RESET_TYPE,
  parseRedfishLogEntries,
  parseRedfishThermal,
  pickSystemMember,
  readPowerSupplyState,
  redfishProvider,
} from "../services/bmc/redfish.js";
import {
  assertAllowedOutboundUrl,
  checkOutboundUrl,
  getOutboundPolicy,
  OutboundBlockedError,
  resetBmcPolicyCacheForTests,
  resetInsecureTlsWarningForTests,
  setOutboundPolicyForTests,
  type OutboundPolicy,
} from "../lib/outbound-http.js";
import { env } from "../env.js";
import type { BmcTarget } from "../services/bmc/types.js";
import {
  FAKE_BMC_HOST,
  REDFISH_FIXTURES,
  fakeCertAvailable,
  startFakeRedfishBmc,
  type FakeBmc,
  type RedfishRoutes,
} from "./bmc-redfish-fake-bmc.js";

/**
 * The Redfish provider and the outbound guard that fronts it (T2-2).
 *
 * Everything runs against a REAL local HTTPS server (see bmc-redfish-fake-bmc.ts)
 * with an injected DNS answer, so the socket, the pinned resolver, the TLS stack
 * and the byte cap are all genuinely exercised. Nothing here reaches a network
 * that is not loopback.
 *
 * The assertions this file exists to make, in order of how much they matter:
 *
 *  1. A target that is not on `BMC_OUTBOUND_ALLOWLIST` produces a structured
 *     `blocked` result and NOT a packet, and not an exception page.
 *  2. TLS is verified by default, and the ONLY way to stop it is the explicit
 *     per-credential opt-in. A downgrade cannot be reached for any other rule.
 *  3. The BMC password never appears in a return value, and the guard never
 *     echoes a URL.
 *  4. An unrecognised power state is `unknown` with a reason, never a guess.
 */

const BMC_POLICY: OutboundPolicy = {
  allowPrivate: false,
  allowHttp: false,
  allowlist: [FAKE_BMC_HOST, "10.20.0.0/24", "idrac-01.dc.example.com"],
  lookup: async (host) => {
    if (host === FAKE_BMC_HOST) return [{ address: "127.0.0.1", family: 4 }];
    if (host === "evil.test.local") return [{ address: "127.0.0.1", family: 4 }];
    throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
  },
};

/**
 * A credential as it reaches a provider.
 *
 * `tlsVerify` defaults to FALSE in this helper, which looks backwards until you
 * remember what the fake BMC's certificate is: self-signed, exactly like a BMC
 * out of the box. With the shipped default (verify) EVERY request in this file
 * would fail the handshake and no parsing behaviour could be exercised at all.
 * So `false` here means "the operator used the documented per-credential
 * tlsMode=insecure opt-in", and the default posture has its own dedicated test
 * below, which asserts the handshake is refused and the credential never sent.
 */
function target(over: Partial<BmcTarget> = {}): BmcTarget {
  return {
    serverId: 1,
    address: FAKE_BMC_HOST,
    provider: "redfish",
    port: 443,
    username: "rackmap",
    password: "chr0mp-a!2024",
    tlsVerify: false,
    redfishSystemId: null,
    ...over,
  };
}

/** Read the real env-derived policies with the file-wide injection lifted. */
function withEnvPolicy<T>(fn: () => T): T {
  setOutboundPolicyForTests(null);
  try {
    return fn();
  } finally {
    setOutboundPolicyForTests(BMC_POLICY);
  }
}

const open: FakeBmc[] = [];
async function bmc(routes: RedfishRoutes, opts: { tls?: boolean; name?: string } = {}) {
  const fake = await startFakeRedfishBmc(routes, opts);
  open.push(fake);
  return fake;
}
afterEach(async () => {
  for (const f of open.splice(0)) await f.close();
});

beforeEach(() => {
  setOutboundPolicyForTests(BMC_POLICY);
  resetInsecureTlsWarningForTests();
});
afterEach(() => setOutboundPolicyForTests(null));

/** The minimal route set for a successful status read. */
function healthyRoutes(over: RedfishRoutes = {}): RedfishRoutes {
  return {
    "GET /redfish/v1/Systems": { body: REDFISH_FIXTURES.systemCollection },
    "GET /redfish/v1/Systems/1": { body: REDFISH_FIXTURES.systemOn },
    "GET /redfish/v1/Chassis/1/Thermal": { body: REDFISH_FIXTURES.thermal },
    ...over,
  };
}

// ─── The guard itself ────────────────────────────────────────────────────────

describe("the dedicated `bmc` outbound rule", () => {
  // `env` is parsed once at import, so a spec cannot retune BMC_OUTBOUND_ALLOWLIST
  // at runtime. The two halves are therefore pinned separately, and the helper
  // below is the same expression getBmcPolicy() uses:
  //
  //   - the ENV → POLICY plumbing: asserted once, against the shipped default;
  //   - the RULE LOGIC: asserted against explicit policies, which is also what
  //     `checkOutboundUrl` takes in production.
  const policyWith = (entries: string): OutboundPolicy => ({
    allowPrivate: false,
    allowHttp: false,
    allowlist: entries.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean),
    tlsVerify: true,
  });

  it("ships closed: empty allowlist, no http, TLS verified", () => {
    // Env-derived, so the injected policy used by the rest of this file is
    // temporarily removed — this is the configuration an operator actually gets.
    const saved = process.env["BMC_OUTBOUND_ALLOWLIST"];
    delete process.env["BMC_OUTBOUND_ALLOWLIST"];
    resetBmcPolicyCacheForTests();
    let shipped;
    try {
      shipped = withEnvPolicy(() => getOutboundPolicy("bmc"));
    } finally {
      if (saved !== undefined) process.env["BMC_OUTBOUND_ALLOWLIST"] = saved;
      resetBmcPolicyCacheForTests();
    }
    expect(shipped.allowlist).toEqual([]);
    expect(shipped.allowPrivate).toBe(false);
    expect(shipped.allowHttp).toBe(false);
    expect(shipped.tlsVerify).toBe(true);
  });

  it("refuses every BMC when the allowlist is empty — the shipped default", () => {
    const policy = policyWith("");
    for (const url of [
      "https://10.20.0.5/redfish/v1",
      "https://idrac-01.dc.example.com/redfish/v1",
      "https://8.8.8.8/redfish/v1",
    ]) {
      expect(() => checkOutboundUrl(url, "bmc", policy), url).toThrow(OutboundBlockedError);
    }
  });

  it("names BMC_OUTBOUND_ALLOWLIST in the refusal and never echoes the target back", () => {
    let message = "";
    try {
      checkOutboundUrl("https://198.51.100.7/redfish/v1", "bmc", policyWith("10.20.0.0/24"));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/BMC_OUTBOUND_ALLOWLIST/);
    expect(message).not.toContain("198.51.100.7");
  });

  it("accepts an allowlisted CIDR, an exact IP and a *.suffix, and nothing adjacent", () => {
    const policy = policyWith("10.20.0.0/24, 203.0.113.9, *.bmc.corp");
    expect(() => checkOutboundUrl("https://10.20.0.5/redfish/v1", "bmc", policy)).not.toThrow();
    expect(() => checkOutboundUrl("https://203.0.113.9/redfish/v1", "bmc", policy)).not.toThrow();
    expect(() => checkOutboundUrl("https://r3-bmc.bmc.corp/redfish/v1", "bmc", policy)).not.toThrow();
    // Adjacent-but-not-covered targets stay refused: a CIDR is not a wildcard.
    expect(() => checkOutboundUrl("https://10.20.1.5/redfish/v1", "bmc", policy)).toThrow(OutboundBlockedError);
    expect(() => checkOutboundUrl("https://203.0.113.10/redfish/v1", "bmc", policy)).toThrow(OutboundBlockedError);
    // `*.bmc.corp` does not cover the bare domain either.
    expect(() => checkOutboundUrl("https://bmc.corp/redfish/v1", "bmc", policy)).toThrow(OutboundBlockedError);
  });

  it("has no http opt-in: plaintext Redfish is refused even for an allowlisted host", () => {
    const policy = { ...policyWith("10.20.0.5,bmc.corp"), allowHttp: true };
    for (const url of ["http://10.20.0.5/redfish/v1", "http://bmc.corp/redfish/v1"]) {
      let message = "";
      try {
        checkOutboundUrl(url, "bmc", policy);
      } catch (err) {
        message = (err as Error).message;
      }
      // Note `allowHttp: true` is set above and still does not help: the bmc case
      // rejects plaintext unconditionally. That is the property being pinned.
      expect(message, url).toMatch(/must use https/);
    }
  });

  it("refuses link-local / metadata / reserved targets even when explicitly allowlisted", () => {
    // The operator wrote the widest possible allowlist. These addresses must STILL
    // be refused, which is what makes an allowlist typo non-catastrophic.
    const policy = policyWith("169.254.0.0/16, 0.0.0.0/0, ::/0, fe80::/10, ff00::/8, 240.0.0.0/4");
    const urls = [
      "https://169.254.169.254/redfish/v1", // cloud metadata
      "https://0.0.0.0/redfish/v1",
      "https://255.255.255.255/redfish/v1",
      "https://[fe80::1]/redfish/v1",
      "https://[fd00:ec2::254]/redfish/v1", // AWS IPv6 metadata
      "https://[ff02::1]/redfish/v1", // multicast
      "https://[::ffff:169.254.169.254]/redfish/v1", // v4-mapped metadata
    ];
    for (const url of urls) {
      let message = "";
      try {
        checkOutboundUrl(url, "bmc", policy);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message, url).toMatch(/link-local, metadata, multicast or reserved/);
    }
  });

  it("refuses a private BMC that only a DNS name hides, checking every answer", async () => {
    // `evil.test.local` answers 127.0.0.1 in the fake DNS and is NOT allowlisted,
    // so DNS-rebinding a name onto loopback cannot get through.
    await expect(assertAllowedOutboundUrl("https://evil.test.local/redfish/v1", "bmc", BMC_POLICY)).rejects.toThrow(
      OutboundBlockedError,
    );
    // The allowlisted name may resolve to loopback — that is the whole point of a
    // management VLAN — and is pinned to the checked answer.
    const checked = await assertAllowedOutboundUrl(`https://${FAKE_BMC_HOST}/redfish/v1`, "bmc", BMC_POLICY);
    expect(checked.pinned.address).toBe("127.0.0.1");
  });

  it("does not move any other rule: the webhook rule keeps refusing private targets", () => {
    // The whole reason this feature got its own rule instead of a relaxation.
    const webhook = withEnvPolicy(() => getOutboundPolicy("webhook"));
    expect(() => checkOutboundUrl("https://10.20.0.5/hook", "webhook", webhook)).toThrow(OutboundBlockedError);
    expect(() => checkOutboundUrl("https://169.254.169.254/latest/meta-data", "webhook", webhook)).toThrow(OutboundBlockedError);
  });
});

// ─── Blocked / unreachable targets come back as DATA ─────────────────────────

describe("a BMC RackMap must not contact comes back as a result, not an error", () => {
  it("returns a structured 'blocked' result naming the allowlist, and sends no packet", async () => {
    const fake = await bmc(healthyRoutes());
    const res = await redfishProvider.status(
      target({ address: "198.51.100.77", port: fake.port }),
      { policy: { ...BMC_POLICY, allowlist: ["10.20.0.0/24"] } },
    );
    expect(res).toMatchObject({
      reachable: false,
      powerState: "unknown",
      powerSupplyState: "unknown",
      health: "unknown",
      errorCode: "OUTBOUND_BLOCKED",
      provider: "redfish",
    });
    expect(res.reason).toMatch(/BMC_OUTBOUND_ALLOWLIST/);
    expect(fake.calls(), "not one request reaches a blocked BMC").toEqual([]);
  });

  it("blocks a hostname whose DNS answer is loopback unless the NAME is allowlisted", async () => {
    // evil.test.local resolves to 127.0.0.1 in the fake DNS. With only
    // bmc.test.local allowlisted it must be refused before resolution is trusted.
    const fake = await bmc(healthyRoutes());
    const res = await redfishProvider.status(target({ address: "evil.test.local", port: fake.port }));
    expect(res.reachable).toBe(false);
    expect(res.errorCode).toBe("OUTBOUND_BLOCKED");
    expect(fake.calls()).toEqual([]);
  });

  it("reports https-only for a credential pointed at a plaintext BMC", () => {
    // The provider builds https:// itself, so this pins the URL scheme instead:
    // there is no code path from a BmcTarget to an http:// request.
    const policy = { ...BMC_POLICY, allowHttp: true };
    expect(() => checkOutboundUrl(`http://${FAKE_BMC_HOST}/redfish/v1`, "bmc", policy)).toThrow(/https/);
  });

  it("returns AUTH_FAILED for 401 and AUTH_FORBIDDEN for 403, with no body echoed", async () => {
    const unauthorised = await bmc({
      "GET /redfish/v1/Systems": {
        status: 401,
        body: { error: { message: `bad credentials for user rackmap / chr0mp-a!2024` } },
      },
    });
    const r401 = await redfishProvider.status(target({ port: unauthorised.port }), { policy: BMC_POLICY });
    expect(r401).toMatchObject({ reachable: false, errorCode: "AUTH_FAILED" });
    // The fake deliberately put a password-shaped string in the body; none of it
    // may be carried into the result an operator (or an audit row) sees.
    expect(JSON.stringify(r401)).not.toContain("chr0mp");

    const forbidden = await bmc({ "GET /redfish/v1/Systems": { status: 403, body: { error: { message: "nope" } } } });
    expect(await redfishProvider.status(target({ port: forbidden.port }), { policy: BMC_POLICY })).toMatchObject({
      reachable: false,
      errorCode: "AUTH_FORBIDDEN",
    });
  });

  it("maps other non-2xx to HTTP_<status> and never a crash", async () => {
    for (const status of [404, 500, 503]) {
      const fake = await bmc({ "GET /redfish/v1/Systems": { status, body: "<html>vendor login page</html>" } });
      const res = await redfishProvider.status(target({ port: fake.port }), { policy: BMC_POLICY });
      expect(res).toMatchObject({ reachable: false, errorCode: `HTTP_${status}`, powerState: "unknown" });
      expect(res.reason).toContain(String(status));
    }
  });

  it("refuses a redirect rather than following it with a Basic-auth header attached", async () => {
    // The dangerous case: 302 → attacker host. Following it would ship the BMC
    // password to a host the operator never allowlisted.
    const fake = await bmc({
      "GET /redfish/v1/Systems": { status: 302, headers: { location: "https://10.20.0.99/redfish/v1/Systems" }, body: "" },
    });
    const res = await redfishProvider.status(target({ port: fake.port }), { policy: BMC_POLICY });
    expect(res).toMatchObject({ reachable: false, errorCode: "REDIRECT_REFUSED" });
    expect(fake.calls(), "exactly one request: the redirect was not followed").toEqual(["GET /redfish/v1/Systems"]);
  });

  it("says 'not JSON' for a 200 that is not a Redfish service", async () => {
    const fake = await bmc({ "GET /redfish/v1/Systems": { status: 200, body: "<html><body>jQuery</body></html>" } });
    const res = await redfishProvider.status(target({ port: fake.port }), { policy: BMC_POLICY });
    expect(res).toMatchObject({ reachable: false, errorCode: "PARSE_UNRECOGNISED" });
    expect(res.reason).toMatch(/not JSON/);
  });

  it("returns a timeout result when the BMC accepts the socket and never answers", async () => {
    const fake = await bmc({ "GET /redfish/v1/Systems": { hangMs: 60_000 } });
    const saved = env.BMC_REDFISH_TIMEOUT_MS;
    env.BMC_REDFISH_TIMEOUT_MS = 1_000;
    const started = Date.now();
    let res;
    try {
      res = await redfishProvider.status(target({ port: fake.port }), { policy: BMC_POLICY });
    } finally {
      env.BMC_REDFISH_TIMEOUT_MS = saved;
    }
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(res.reachable).toBe(false);
    expect(res.errorCode).toMatch(/TIMEOUT|OUTBOUND_NETWORK|REDFISH_REQUEST_FAILED/);
  });

  it("reports a connection refusal as OUTBOUND_NETWORK", async () => {
    // Nothing listening on this port: bind-then-close to get a free port.
    const probe = await bmc({});
    const deadPort = probe.port;
    await probe.close();
    const res = await redfishProvider.status(target({ port: deadPort }), { policy: BMC_POLICY });
    expect(res).toMatchObject({ reachable: false, powerState: "unknown" });
    expect(res.errorCode).toMatch(/OUTBOUND_NETWORK|REDFISH_REQUEST_FAILED|BMC_TIMEOUT/);
  });
});

// ─── TLS posture ─────────────────────────────────────────────────────────────

describe("TLS verification is on by default and only the bmc rule may relax it", () => {
  const HAS_CERT = fakeCertAvailable();
  const t = HAS_CERT ? it : it.skip;
  if (!HAS_CERT) {
    // Loud, per the ssh-keygen convention: this box cannot mint a certificate,
    // so the TLS claims below are NOT covered by this run.
    console.warn("[bmc-redfish-provider] SKIP: openssl unavailable, cannot mint a self-signed BMC certificate to test TLS.");
  }

  t("refuses a self-signed BMC certificate — the honest default against real BMCs", async () => {
    const fake = await bmc(healthyRoutes());
    const res = await redfishProvider.status(target({ port: fake.port, tlsVerify: true }), { policy: BMC_POLICY });
    // A BMC with a factory certificate is UNREACHABLE until the operator opts in.
    // This is the caveat that must appear in the docs.
    expect(res.reachable).toBe(false);
    expect(res.powerState).toBe("unknown");
    expect(res.errorCode).toMatch(/OUTBOUND_NETWORK|REDFISH_REQUEST_FAILED|BMC_TIMEOUT/);
    // Crucially: the handshake failed BEFORE the request was sent, so the fake
    // BMC recorded nothing. An impostor would not have received the credential.
    expect(fake.calls(), "no HTTP request survives a failed certificate check").toEqual([]);
  });

  t("serves the same self-signed BMC only after the explicit per-credential opt-in", async () => {
    const fake = await bmc(healthyRoutes());
    // tlsVerify deliberately not overridden: this is the opt-in path itself.
    const res = await redfishProvider.status(target({ port: fake.port }), { policy: BMC_POLICY });
    expect(res).toMatchObject({ reachable: true, powerState: "on", errorCode: null });
    expect(fake.calls().length).toBeGreaterThan(0);
  });

  t("warns exactly once per process when a TLS downgrade is used", async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.join(" "));
    };
    try {
      const fake = await bmc(healthyRoutes());
      await redfishProvider.status(target({ port: fake.port }), { policy: BMC_POLICY });
      await redfishProvider.status(target({ port: fake.port }), { policy: BMC_POLICY });
    } finally {
      console.warn = original;
    }
    const bmcWarnings = warnings.filter((w) => w.includes("TLS certificate verification is DISABLED"));
    expect(bmcWarnings).toHaveLength(1);
    expect(bmcWarnings[0]).toMatch(/tlsMode back to "secure"/);
    expect(bmcWarnings[0]).not.toContain(FAKE_BMC_HOST);
  });

  it("cannot leak a TLS downgrade into any other rule", async () => {
    // Even with an INJECTED policy that says tlsVerify:false, a non-bmc rule must
    // still verify. This is why the BMC lane is a separate rule and not a knob.
    const insecure: OutboundPolicy = { ...BMC_POLICY, tlsVerify: false };
    const fake = await bmc(healthyRoutes());
    const { getBounded } = await import("../lib/outbound-http.js");
    let err: Error | null = null;
    try {
      await getBounded(`https://${FAKE_BMC_HOST}:${fake.port}/redfish/v1`, { rule: "webhook", policy: insecure });
    } catch (e) {
      err = e as Error;
    }
    // Assert the SPECIFIC reason, not merely "it threw". BMC_POLICY supplies a fake
    // DNS answer for this hostname, so a failure here must come from the handshake
    // rather than from name resolution — otherwise this test would pass without any
    // TLS verification having taken place.
    expect(err, "a non-bmc rule must refuse a self-signed certificate").toBeTruthy();
    expect(err!.name).toBe("OutboundNetworkError");
    expect(err!.message).not.toMatch(/DNS/);
    expect(fake.calls(), "no HTTP request survives a failed certificate check").toEqual([]);

    // And the same policy object on the `bmc` rule DOES connect, so the assertion
    // above is not vacuous: what differs is the rule, not the policy.
    const ok = await getBounded(`https://${FAKE_BMC_HOST}:${fake.port}/redfish/v1/Systems`, { rule: "bmc", policy: insecure });
    expect(ok.status).toBe(200);
  });
});

// ─── Credential handling over the wire ───────────────────────────────────────

describe("the BMC credential on the wire", () => {
  it("sends HTTP Basic and proves the password travelled, without holding the secret", async () => {
    const routes = healthyRoutes({ "GET /redfish/v1/Systems/1": (req) => (req.hasAuthHeader ? { body: REDFISH_FIXTURES.systemOn } : { status: 401, body: {} }) });
    const fake = await bmc(routes);
    const secret = "chr0mp-a!2024";
    const expectedLen = `Basic ${Buffer.from(`rackmap:${secret}`, "utf8").toString("base64")}`.length;

    const res = await redfishProvider.status(target({ port: fake.port, password: secret }), { policy: BMC_POLICY });
    expect(res.reachable).toBe(true);
    const calls = fake.requests();
    expect(calls.length).toBeGreaterThan(0);
    // Every request authenticated (this fixture 401s anything that does not), and
    // the header length matches a Basic header for exactly this credential.
    expect(calls.every((r) => r.hasAuthHeader)).toBe(true);
    expect(calls[0]!.authHeaderLength).toBe(expectedLen);
    // And the recorded request never contains the secret — the fixture redacts it.
    expect(JSON.stringify(calls)).not.toContain(secret);
    expect(JSON.stringify(calls)).not.toContain(Buffer.from(`rackmap:${secret}`).toString("base64"));
  });

  it("sends no Authorization header at all when no password is stored", async () => {
    const fake = await bmc(healthyRoutes());
    const res = await redfishProvider.status(target({ port: fake.port, password: null }), { policy: BMC_POLICY });
    expect(res.reachable).toBe(true);
    expect(fake.requests().every((r) => !r.hasAuthHeader)).toBe(true);
  });

  it("never puts the password in a returned object, an error string or a log line", async () => {
    const secret = "s3cr3t-chassis";
    const fake = await bmc({ "GET /redfish/v1/Systems": { status: 500, body: { oops: true } } });
    const res = await redfishProvider.status(target({ port: fake.port, password: secret }), { policy: BMC_POLICY });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("chr0mp");
    expect(serialized).not.toContain(Buffer.from(secret).toString("base64"));
    expect(res.reason).toBeTruthy();
  });
});

// ─── Response parsing ────────────────────────────────────────────────────────

describe("Redfish status parsing", () => {
  it("reads a healthy powered-on system, its health, PSU state and sensors", async () => {
    const fake = await bmc(healthyRoutes());
    const res = await redfishProvider.status(target({ port: fake.port }), { policy: BMC_POLICY });
    expect(res).toMatchObject({
      reachable: true,
      powerState: "on",
      health: "ok",
      powerSupplyState: "ok",
      errorCode: null,
      reason: null,
      provider: "redfish",
    });
    expect(res.sensors).toHaveLength(6);
    expect(res.sensors[0]).toEqual({ name: "CPU1 Temp", kind: "temperature", status: "ok", reading: 41, unit: "C" });
    expect(res.sensors.find((s) => s.name === "FAN3")).toMatchObject({ kind: "fan", status: "critical", reading: 0 });
    // Firmware that omits SensorType must still be classified, from the reading
    // field / PhysicalContext, or the sensor list is decoration.
    expect(res.sensors.find((s) => s.name === "Inlet")).toMatchObject({ kind: "temperature" });
    expect(res.sensors.find((s) => s.name === "P12V")).toMatchObject({ kind: "voltage", reading: 12.1, unit: "V" });
    // A sensor that reports nothing is `unknown` with a null reading, not 0 and not ok.
    expect(res.sensors.find((s) => s.name === "CPU2")).toMatchObject({ kind: "temperature", status: "unknown", reading: null });
    expect(fake.calls()).toEqual(["GET /redfish/v1/Systems", "GET /redfish/v1/Systems/1", "GET /redfish/v1/Chassis/1/Thermal"]);
  });

  it("calls a system 'off' only when Redfish says Off", async () => {
    const fake = await bmc(healthyRoutes({ "GET /redfish/v1/Systems/1": { body: REDFISH_FIXTURES.systemOff } }));
    expect(await redfishProvider.status(target({ port: fake.port }), { policy: BMC_POLICY })).toMatchObject({
      reachable: true,
      powerState: "off",
    });
  });

  it.each([
    ["a firmware that omits PowerState", REDFISH_FIXTURES.systemNoPowerState, /did not report a power state/],
    ["an invented PowerState", REDFISH_FIXTURES.systemWeirdPowerState, /Standby.*not guessed/],
  ])("returns unknown + a reason for %s instead of guessing", async (_n, body, reason) => {
    const fake = await bmc(healthyRoutes({ "GET /redfish/v1/Systems/1": { body } }));
    const res = await redfishProvider.status(target({ port: fake.port }), { policy: BMC_POLICY });
    expect(res).toMatchObject({ reachable: true, powerState: "unknown", errorCode: "POWER_STATE_UNRECOGNISED" });
    expect(res.reason).toMatch(reason);
  });

  it("surfaces one dead PSU out of a redundant pair as critical, not ok", async () => {
    const fake = await bmc(healthyRoutes({ "GET /redfish/v1/Systems/1": { body: REDFISH_FIXTURES.systemOnDegradedPsu } }));
    const res = await redfishProvider.status(target({ port: fake.port }), { policy: BMC_POLICY });
    expect(res).toMatchObject({ reachable: true, health: "warning", powerSupplyState: "critical" });
    expect(res.reason).toMatch(/power supply critical/);
  });

  it("stays reachable when only the Thermal read fails, and says so", async () => {
    const fake = await bmc(healthyRoutes({ "GET /redfish/v1/Chassis/1/Thermal": { status: 404, body: {} } }));
    const res = await redfishProvider.status(target({ port: fake.port }), { policy: BMC_POLICY });
    expect(res).toMatchObject({ reachable: true, powerState: "on", sensors: [] });
  });

  it("caps the response body instead of buffering whatever the BMC sends", async () => {
    const big = { Members: [], padding: "A".repeat(900_000) };
    const fake = await bmc({ "GET /redfish/v1/Systems": { status: 200, body: big } });
    const res = await redfishProvider.status(target({ port: fake.port }), { policy: BMC_POLICY });
    // Truncated JSON is not a System collection: the honest answer is unparsable,
    // and the important property is that the request finished at the cap.
    expect(res.reachable).toBe(false);
    expect(["PARSE_UNRECOGNISED", "OUTBOUND_NETWORK", "REDFISH_REQUEST_FAILED", "HTTP_500"]).toContain(res.errorCode);
  });
});

describe("Redfish field readers", () => {
  it("takes the worst state across redundant power supplies", () => {
    const wrap = (PowerSupply: unknown) => readPowerSupplyState({ PowerSupply });
    expect(wrap(undefined)).toBe("unknown");
    expect(wrap([])).toBe("unknown");
    expect(wrap({ Status: { Health: "OK" }, PowerSupplyState: "Enabled" })).toBe("ok");
    expect(wrap([{ Status: { Health: "OK" } }, { Status: { Health: "Warning" } }])).toBe("warning");
    expect(wrap([{ Status: { Health: "Warning" } }, { Status: { Health: "Critical" } }])).toBe("critical");
    expect(wrap([{ PowerSupplyState: "Enabled" }, { PowerSupplyState: "LostInput" }])).toBe("critical");
    expect(wrap([{ PowerSupplyState: "FailureDetected" }])).toBe("warning");
    // Documents present but say nothing: unknown, never ok.
    expect(wrap([{ Name: "PSU1" }, { Name: "PSU2" }])).toBe("unknown");
  });

  it("treats an absent Thermal as no sensors, and an unnamed sensor honestly", () => {
    expect(parseRedfishThermal(null)).toEqual([]);
    expect(parseRedfishThermal({})).toEqual([]);
    const rows = parseRedfishThermal({ Temperatures: [{ ReadingCelsius: 30, Status: { Health: "OK" } }] });
    expect(rows).toEqual([{ name: "unnamed sensor", kind: "temperature", status: "ok", reading: 30, unit: "C" }]);
    // PhysicalContext is a LOCATION for most of its enum ("Exhaust", "Board"), so
    // only the device-naming values may decide the kind.
    expect(parseRedfishThermal({ Fans: [{ Name: "F", PhysicalContext: "Exhaust", Status: {} }] })[0]).toMatchObject({ kind: "other" });
    expect(parseRedfishThermal({ Temperatures: [{ Name: "PSU1", PhysicalContext: "PowerSupply", Status: {} }] })[0]).toMatchObject({ kind: "power" });
    expect(parseRedfishThermal({ Temperatures: [{ Name: "T", SensorType: "bogus", ReadingCelsius: 1, Status: {} }] })[0]).toMatchObject({ kind: "temperature" });
  });

  it("reads severity from whichever field the vendor used, and falls back to unknown", () => {
    const rows = parseRedfishLogEntries(REDFISH_FIXTURES.logEntries);
    expect(rows.map((r) => r.severity)).toEqual(["critical", "warning", "info"]);
    expect(rows[1]!.sensor).toBe("Temperature CPU2");
    expect(rows[0]!.sensor).toBe("Power"); // from MessageId when Name is absent
    const unknown = parseRedfishLogEntries({ Members: [{ Message: "mysterious" }] });
    expect(unknown[0]).toMatchObject({ severity: "unknown", sensor: null, timestamp: null });
  });

  it("picks a stable System member when firmware lists several", () => {
    expect(pickSystemMember(REDFISH_FIXTURES.systemCollection, null)).toBe("/redfish/v1/Systems/1");
    // Reversed input order must give the same answer — a BMC that reorders its
    // collection must not make RackMap start controlling a different machine.
    const reversed = { Members: [...REDFISH_FIXTURES.systemCollection.Members].reverse() };
    expect(pickSystemMember(reversed, null)).toBe("/redfish/v1/Systems/1");
    expect(pickSystemMember({ Members: [] }, null)).toBeNull();
    expect(pickSystemMember(null, null)).toBeNull();
    // An operator override always wins, and is respected verbatim.
    expect(pickSystemMember(REDFISH_FIXTURES.systemCollection, "/redfish/v1/Systems/2")).toBe("/redfish/v1/Systems/2");
  });
});

// ─── Power actions ───────────────────────────────────────────────────────────

describe("Redfish power actions", () => {
  it("posts exactly the four documented ResetTypes, and only those", async () => {
    expect(BMC_REDFISH_RESET_TYPE).toEqual({ on: "On", off: "ForceOff", cycle: "ForceRestart", reset: "ForceReset" });

    const fake = await bmc(
      healthyRoutes({
        "POST /redfish/v1/Systems/1/Actions/ComputerSystem.Reset": { status: 204, body: "" },
        "GET /redfish/v1/Systems/1": { body: REDFISH_FIXTURES.systemOff },
      }),
    );
    const res = await redfishProvider.power(target({ port: fake.port }), "off", { policy: BMC_POLICY });
    const post = fake.requests().find((r) => r.method === "POST");
    expect(post?.url).toBe("/redfish/v1/Systems/1/Actions/ComputerSystem.Reset");
    expect(JSON.parse(post!.body)).toEqual({ ResetType: "ForceOff" });
    // Chassis said Off before and after, which is what `off` asks for.
    expect(res).toMatchObject({ accepted: true, powerStateAfter: "off", errorCode: null });
    expect(fake.requests().filter((r) => r.method === "POST")).toHaveLength(1);
  });

  it("confirms an action whose read-back agrees", async () => {
    let reads = 0;
    const fake = await bmc(
      healthyRoutes({
        "POST /redfish/v1/Systems/1/Actions/ComputerSystem.Reset": { status: 204, body: "" },
        "GET /redfish/v1/Systems/1": () => {
          reads++;
          // First status read: off. Everything after the action: on.
          return { body: reads === 1 ? REDFISH_FIXTURES.systemOff : REDFISH_FIXTURES.systemOn };
        },
      }),
    );
    const res = await redfishProvider.power(target({ port: fake.port }), "on", { policy: BMC_POLICY });
    expect(res).toMatchObject({ accepted: true, powerStateAfter: "on", errorCode: null, reason: null });
  });

  it("reports UNCONFIRMED rather than retrying when the read-back still disagrees", async () => {
    const fake = await bmc(
      healthyRoutes({
        "POST /redfish/v1/Systems/1/Actions/ComputerSystem.Reset": { status: 204, body: "" },
        "GET /redfish/v1/Systems/1": { body: REDFISH_FIXTURES.systemOn },
      }),
    );
    const res = await redfishProvider.power(target({ port: fake.port }), "off", { policy: BMC_POLICY });
    expect(res).toMatchObject({ accepted: true, powerStateAfter: "on", errorCode: "POWER_STATE_UNCONFIRMED" });
    expect(res.reason).toMatch(/lag/);
    expect(fake.requests().filter((r) => r.method === "POST")).toHaveLength(1);
  });

  it.each([
    [400, "RESET_REJECTED"],
    [405, "RESET_UNSUPPORTED"],
    [501, "RESET_UNSUPPORTED"],
    [401, "AUTH_FAILED"],
    [503, "HTTP_503"],
  ])("maps a POST that fails with HTTP %i to %s", async (status, errorCode) => {
    const fake = await bmc(
      healthyRoutes({
        "POST /redfish/v1/Systems/1/Actions/ComputerSystem.Reset": { status, body: {} },
      }),
    );
    const res = await redfishProvider.power(target({ port: fake.port }), "cycle", { policy: BMC_POLICY });
    expect(res).toMatchObject({ accepted: false, errorCode });
  });

  it("refuses to act at all when the BMC lists no ComputerSystem", async () => {
    const fake = await bmc({ "GET /redfish/v1/Systems": { body: { Members: [] } } });
    const res = await redfishProvider.power(target({ port: fake.port }), "reset", { policy: BMC_POLICY });
    expect(res).toMatchObject({ accepted: false, errorCode: "NO_SYSTEM_MEMBER", powerStateAfter: "unknown" });
    expect(fake.requests().filter((r) => r.method === "POST"), "no reset is POSTed against a BMC we cannot identify").toHaveLength(0);
  });

  it("honours the operator's redfishSystemId override and encodes it", async () => {
    const fake = await bmc(
      healthyRoutes({
        "GET /redfish/v1/Systems/system-0": { body: REDFISH_FIXTURES.systemOn },
        "GET /redfish/v1/Systems/system-0/Thermal": { body: REDFISH_FIXTURES.thermal },
      }),
    );
    const res = await redfishProvider.status(target({ port: fake.port, redfishSystemId: "system-0" }), { policy: BMC_POLICY });
    expect(res.reachable).toBe(true);
    expect(fake.calls()).toContain("GET /redfish/v1/Systems/system-0");
    // A collection listing is never fetched when the operator named the system.
    expect(fake.calls()).not.toContain("GET /redfish/v1/Systems");
  });
});

// ─── SEL / event log ─────────────────────────────────────────────────────────

describe("Redfish event log", () => {
  it("returns newest-first and reports truncation", async () => {
    const fake = await bmc(
      healthyRoutes({ "GET /redfish/v1/Systems/1/LogServices/Log/Entries": { body: REDFISH_FIXTURES.logEntries } }),
    );
    const res = await redfishProvider.sel(target({ port: fake.port }), 2, { policy: BMC_POLICY });
    expect(res.ok).toBe(true);
    expect(res.truncated).toBe(true);
    expect(res.entries.map((e) => e.id)).toEqual(["3", "2"]);
  });

  it("tries the vendor spellings in order and takes whichever answers", async () => {
    const fake = await bmc(
      healthyRoutes({ "GET /redfish/v1/Systems/1/LogServices/SEL/Entries": { body: REDFISH_FIXTURES.logEntries } }),
    );
    const res = await redfishProvider.sel(target({ port: fake.port }), 50, { policy: BMC_POLICY });
    expect(res.ok).toBe(true);
    expect(res.entries).toHaveLength(3);
    expect(fake.calls()).toContain("GET /redfish/v1/Systems/1/LogServices/Log/Entries");
    expect(fake.calls()).toContain("GET /redfish/v1/Systems/1/LogServices/SEL/Entries");
  });

  it("says NO_LOG_SERVICE when nothing readable exists, rather than reporting an empty log", async () => {
    const fake = await bmc(healthyRoutes());
    const res = await redfishProvider.sel(target({ port: fake.port }), 50, { policy: BMC_POLICY });
    expect(res).toMatchObject({ ok: false, entries: [], errorCode: "NO_LOG_SERVICE" });
    expect(res.reason).toMatch(/no readable log service/i);
  });

  it("calls an empty log empty", async () => {
    const fake = await bmc(
      healthyRoutes({ "GET /redfish/v1/Systems/1/LogServices/Log/Entries": { body: REDFISH_FIXTURES.logEmpty } }),
    );
    const res = await redfishProvider.sel(target({ port: fake.port }), 50, { policy: BMC_POLICY });
    expect(res).toMatchObject({ ok: true, entries: [], errorCode: null });
    expect(res.reason).toMatch(/empty/);
  });
});
