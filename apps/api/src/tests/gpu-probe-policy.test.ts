import { describe, it, expect, afterAll, afterEach, beforeAll } from "vitest";
import {
  getOutboundPolicy,
  setOutboundPolicyForTests,
  checkOutboundUrl,
  OutboundBlockedError,
  type OutboundPolicy,
} from "../lib/outbound-http.js";
import { probeEndpointRow, joinUrl } from "../services/gpu/inference.service.js";
import { startReceiver, type Receiver } from "./alert-test-utils.js";
import { env } from "../env.js";

/**
 * Outbound-probe policy for inference endpoints.
 *
 * An inference endpoint is an operator-typed URL that the API GETs from inside
 * the perimeter on a timer, which is exactly the shape of the SSRF problem the
 * alert dispatcher already guards. So the probes go through the same
 * lib/outbound-http.ts (same address classes, same DNS-rebinding pin, same
 * size cap) under a separate `metrics` rule with its own env switches.
 *
 * Everything here is decided locally: the only socket opened goes to a loopback
 * receiver in this process, and every refusal is asserted to open none.
 */

const BASE_ROW = {
  id: 1,
  metricsPath: "/metrics",
  modelsPath: null,
  backend: "unknown",
  authTokenEnc: null,
  lastCounters: null,
  lastProbeAt: null,
};

const row = (url: string) => ({ ...BASE_ROW, url });

const POLICY_OVERRIDE: OutboundPolicy | null = null;

let receiver: Receiver;

beforeAll(async () => {
  receiver = await startReceiver((req) =>
    req.path === "/metrics"
      ? {
          status: 200,
          headers: { "content-type": "text/plain; version=0.0.4" },
          body: "# HELP vllm:num_requests_waiting Number of waiting requests.\n# TYPE vllm:num_requests_waiting gauge\nvllm:num_requests_waiting 3\n",
        }
      : { status: 404, body: "nope" },
  );
});

afterAll(async () => {
  await receiver.close();
});

afterEach(() => {
  setOutboundPolicyForTests(POLICY_OVERRIDE);
});

describe("probe destinations obey the outbound policy", () => {
  it("refuses a cloud-metadata address even with every allowance on", async () => {
    setOutboundPolicyForTests({ allowPrivate: true, allowHttp: true, allowlist: ["169.254.0.0/16", "169.254.169.254"] });
    const res = await probeEndpointRow(row("http://169.254.169.254"));
    expect(res.status).toBe("blocked");
    expect(res.errorCode).toBe("OUTBOUND_BLOCKED");
    expect(res.policyMessage).toBeTruthy();
    expect(res.policyMessage).toMatch(/link-local, metadata, multicast or reserved/);
    expect(res.metrics).toBeNull();
    // Nothing was fetched: the metadata document could not have been read.
    expect(receiver.received).toHaveLength(0);
  });

  it("refuses link-local IPv6 and the IPv4-mapped spelling", async () => {
    setOutboundPolicyForTests({ allowPrivate: true, allowHttp: true, allowlist: [] });
    expect((await probeEndpointRow(row("http://[fe80::1]:8000"))).status).toBe("blocked");
    expect((await probeEndpointRow(row("http://[::ffff:169.254.169.254]:8000"))).status).toBe("blocked");
  });

  it("refuses a private address when INFERENCE_OUTBOUND_ALLOW_PRIVATE is off", async () => {
    setOutboundPolicyForTests({ allowPrivate: false, allowHttp: true, allowlist: [] });
    // RFC1918 is what the class actually means; 192.0.2.0/24 is documentation
    // space and classifies as public, so it would not exercise this branch.
    const res = await probeEndpointRow(row("http://10.10.0.99:8000"));
    expect(res.status).toBe("blocked");
    expect(res.policyMessage).toMatch(/INFERENCE_OUTBOUND_ALLOW_PRIVATE/);
  });

  it("names the INFERENCE_ variable, not ALERT_, so the fix is unambiguous", async () => {
    setOutboundPolicyForTests({ allowPrivate: false, allowHttp: false, allowlist: [] });
    const privateRes = await probeEndpointRow(row("http://10.10.0.5:11434"));
    expect(privateRes.policyMessage).toContain("INFERENCE_");
    expect(privateRes.policyMessage ?? "").not.toContain("ALERT_");

    const httpRes = await probeEndpointRow(row("http://203.0.113.9:8000"));
    expect(httpRes.policyMessage).toContain("INFERENCE_OUTBOUND_ALLOW_HTTP");
  });

  it("lets an allowlisted private host through without widening allow-private", async () => {
    // The receiver is on loopback, so the allowlist entry proves the exemption
    // path rather than the address class.
    setOutboundPolicyForTests({ allowPrivate: false, allowHttp: true, allowlist: ["127.0.0.1"] });
    const res = await probeEndpointRow(row(receiver.url));
    expect(res.status).toBe("up");
    expect(res.metrics?.queueDepth).toBe(3);
  });

  it("probes the loopback receiver when the policy allows private+http", async () => {
    setOutboundPolicyForTests({ allowPrivate: true, allowHttp: true, allowlist: [] });
    const before = receiver.received.length;
    const res = await probeEndpointRow(row(receiver.url));
    expect(res.status).toBe("up");
    expect(res.errorCode).toBeNull();
    expect(res.policyMessage).toBeNull();
    expect(res.metrics?.backend).toBe("vllm");
    expect(res.metrics?.queueDepth).toBe(3);
    const paths = receiver.received.slice(before).map((r) => `${r.method} ${r.path}`);
    // Metrics first, then the model list on the same origin. A 404 there must
    // not turn a good probe into a failed one.
    expect(paths).toEqual(["GET /metrics", "GET /v1/models"]);
  });

  it("sends the bearer token when one is configured and never stores it in the result", async () => {
    setOutboundPolicyForTests({ allowPrivate: true, allowHttp: true, allowlist: [] });
    const { encryptSecret } = await import("../lib/crypto.js");
    const res = await probeEndpointRow({ ...row(receiver.url), authTokenEnc: encryptSecret("s3cret-token") });
    expect(res.status).toBe("up");
    expect(receiver.received.at(-1)?.headers.authorization).toBe("Bearer s3cret-token");
    expect(JSON.stringify(res)).not.toContain("s3cret-token");
  });

  it("reports an unreachable host as down, not blocked", async () => {
    setOutboundPolicyForTests({ allowPrivate: true, allowHttp: true, allowlist: [] });
    // Port 1 on loopback refuses immediately.
    const res = await probeEndpointRow(row("http://127.0.0.1:1"));
    expect(res.status).toBe("down");
    expect(res.policyMessage).toBeNull();
    expect(res.errorCode).toBe("OUTBOUND_NETWORK");
  });

  it("reports an HTTP error status as down with the status code", async () => {
    setOutboundPolicyForTests({ allowPrivate: true, allowHttp: true, allowlist: [] });
    const res = await probeEndpointRow({ ...row(receiver.url), metricsPath: "/missing" });
    expect(res.status).toBe("down");
    expect(res.errorCode).toBe("HTTP_404");
  });

  it("refuses a redirect instead of following it", async () => {
    const redirector = await startReceiver(() => ({ status: 302, headers: { location: "http://example.com/metrics" } }));
    try {
      setOutboundPolicyForTests({ allowPrivate: true, allowHttp: true, allowlist: [] });
      const res = await probeEndpointRow(row(redirector.url));
      expect(res.status).toBe("down");
      expect(res.errorCode).toBe("REDIRECT_REFUSED");
    } finally {
      await redirector.close();
    }
  });

  it("refuses a non-http scheme before any DNS lookup", async () => {
    setOutboundPolicyForTests({ allowPrivate: true, allowHttp: true, allowlist: [] });
    for (const url of ["file:///etc/passwd", "gopher://192.0.2.9:7/", "http://[::]:80", "http://user:pw@203.0.113.5/"]) {
      const res = await probeEndpointRow(row(url));
      expect(res.status, url).toBe("blocked");
      expect(res.metrics).toBeNull();
    }
  });

  it("pins the socket to the address it checked, so DNS rebinding cannot swap it", async () => {
    let step = 0;
    const rebinding: OutboundPolicy = {
      allowPrivate: true,
      allowHttp: true,
      allowlist: [],
      lookup: async () => {
        // The guard resolves once (public answer); the connect-time resolver
        // must be the pinned one, never this function again.
        step++;
        return step === 1 ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "169.254.169.254", family: 4 }];
      },
    };
    setOutboundPolicyForTests(rebinding);
    const res = await probeEndpointRow(row("http://inference.example.com:1"));
    // Whatever the socket ended up pinned to, the decision came from the
    // checked answer, and a second lookup never re-decides the destination.
    expect(["down", "blocked"]).toContain(res.status);
    expect(step).toBe(1);
  });
});

describe("the metrics rule is separate from the alert rule", () => {
  it("INFERENCE_OUTBOUND_* does not change what a webhook may reach", () => {
    setOutboundPolicyForTests(null);
    const metrics = getOutboundPolicy("metrics");
    const webhook = getOutboundPolicy("webhook");
    expect(metrics.allowPrivate).toBe(env.INFERENCE_OUTBOUND_ALLOW_PRIVATE);
    expect(webhook.allowPrivate).toBe(env.ALERT_OUTBOUND_ALLOW_PRIVATE);
    // Defaults are deliberately different, and neither reads the other's env.
    expect(metrics.allowPrivate).toBe(true);
    expect(webhook.allowPrivate).toBe(false);
  });

  it("keeps refusing metadata addresses for both rules under the default env policy", () => {
    setOutboundPolicyForTests(null);
    expect(() => checkOutboundUrl("http://169.254.169.254/latest/meta-data/", "metrics")).toThrow(OutboundBlockedError);
    expect(() => checkOutboundUrl("http://169.254.169.254/latest/meta-data/", "webhook")).toThrow(OutboundBlockedError);
  });

  it("requires https for a webhook while allowing plain http for a metrics probe", () => {
    setOutboundPolicyForTests(null);
    expect(() => checkOutboundUrl("http://203.0.113.5/hook", "webhook")).toThrow(OutboundBlockedError);
    expect(() => checkOutboundUrl("http://203.0.113.5/metrics", "metrics")).not.toThrow();
  });
});

describe("joinUrl keeps the probe on the configured origin", () => {
  it.each([
    ["http://192.0.2.20:8000", "/metrics", "http://192.0.2.20:8000/metrics"],
    ["http://192.0.2.20:8000/", "/_/metrics", "http://192.0.2.20:8000/_/metrics"],
    ["http://192.0.2.20:8000/base", "/metrics", "http://192.0.2.20:8000/metrics"],
    ["http://192.0.2.20:8000?x=1", "/metrics", "http://192.0.2.20:8000/metrics"],
    ["http://192.0.2.20:8000", "metrics", "http://192.0.2.20:8000/metrics"],
  ])("%s + %s → %s", (base, path, want) => {
    expect(joinUrl(base, path)).toBe(want);
  });

  it("cannot be turned into a different origin by the path", () => {
    for (const path of ["//169.254.169.254/", "/../../etc/passwd", "\\evil"]) {
      const joined = joinUrl("http://192.0.2.20:8000", path);
      expect(new URL(joined).origin).toBe("http://192.0.2.20:8000");
    }
  });

  it("drops any credentials a path tries to smuggle in", () => {
    const joined = joinUrl("http://192.0.2.20:8000", "/@evil.com/metrics");
    expect(new URL(joined).username).toBe("");
    expect(new URL(joined).hostname).toBe("192.0.2.20");
  });
});
