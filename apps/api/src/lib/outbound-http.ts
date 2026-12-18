import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import net from "node:net";
import { env } from "../env.js";

/**
 * Outbound HTTP for alert channels, with an SSRF guard.
 *
 * An alert channel is an admin-supplied URL that the API POSTs to from inside
 * the network perimeter, on a timer, with no human watching. Without a guard it
 * is a request-forgery primitive: point a "webhook" at 169.254.169.254 and the
 * delivery log hands back cloud metadata; point it at an internal admin panel
 * and the dispatcher pokes it every few seconds. (http-check.ts has no such
 * guard — the health probe is its own, separate problem.)
 *
 * What this module guarantees:
 *   - Per-type host policy: a "Slack" channel can only talk to Slack, and so on.
 *   - The hostname is resolved HERE, every resolved address is checked, and the
 *     socket is pinned to the checked address through a custom `lookup`. The
 *     connect-time resolution can therefore not differ from the checked one
 *     (DNS rebinding), and TLS still verifies the certificate for the hostname.
 *   - Every step is bounded: DNS by OUTBOUND_DNS_TIMEOUT_MS, then the request
 *     and response by the caller's timeout. Both are retryable failures.
 *   - Redirects are never followed; a 3xx is reported as a failure.
 *   - Responses are read up to `maxResponseBytes` (4 KB) and then dropped.
 *   - URLs are never logged or put into errors: Telegram bot tokens and webhook
 *     secrets live in them.
 *
 * The policy is injectable so tests can allow 127.0.0.1 and fake DNS answers
 * without any real network access.
 */

/**
 * `metrics` is the generic policy used by the GPU/inference probes: same rules as
 * a webhook (any host, https unless opted in, no metadata addresses), but a
 * SEPARATE env switch set, so enabling inference polling on a private LAN does
 * not silently widen what an alert webhook may reach.
 */
/**
 * `bmc` is the out-of-band management rule (T2-2, Redfish). It is the strictest
 * rule in this file, which is the opposite of what you would expect — a BMC is
 * private by nature — and that is exactly why it gets its own rule instead of a
 * relaxation of an existing one. See `getBmcPolicy` for the reasoning.
 *
 * `netbox` is the CMDB publish rule (T3-A). Same shape as `bmc` — allowlist-only,
 * no blanket private switch — but a self-hosted NetBox normally lives on a
 * private network, so the allowlist is expected to contain RFC1918 CIDRs.
 * See `getNetBoxPolicy`.
 */
export type OutboundMethod = "GET" | "HEAD" | "POST" | "PUT" | "DELETE" | "PATCH";

/**
 * `cloud` is the T3-C cloud inventory sync rule: HTTPS GETs against the public
 * management APIs of Hetzner / DigitalOcean / OVH / AWS / GCP. It is allowlist
 * based like `bmc` (the hosts are a fixed, known set, not "anything public"),
 * but the list ships pre-populated with the vendors' real API hosts — the
 * feature would be useless if every operator had to re-derive them. Private
 * space and metadata space are refused with no switch, because a cloud API
 * token that can be redirected into the LAN is how a read-only sync becomes a
 * lateral-movement tool. `CLOUD_SYNC_ALLOWLIST` adds hosts (operator-run
 * endpoints, tests); it never removes from the default set except by making a
 * host unnecessary.
 *
 * `discovery` is NOT in this union: active scanning is raw TCP, not HTTP, so it
 * cannot ride `requestChecked`. It shares this file's address classification and
 * gets `checkDiscoveryAddressAllowed()` instead, which is the same policy
 * decision in the shape a socket probe can consume.
 *
 * `otel` is the T3-OTEL exporter rule: OTLP/HTTP pushes to a collector, which
 * in practice lives on the LAN. Unlike the other rules it is loopback/private-
 * only — a public collector endpoint must go through a webhook-style rule, not
 * this one. See `getOtelPolicy`.
 */
export type OutboundRule =
  | "slack"
  | "teams"
  | "discord"
  | "pagerduty"
  | "telegram"
  | "webhook"
  | "metrics"
  | "bmc"
  | "netbox"
  | "objectstore"
  | "cloud"
  | "otel"
  /** T4-AUTH: OpenID-provider traffic (discovery, JWKS, token exchange). */
  | "idp";

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface OutboundPolicy {
  /** Allow RFC1918 / loopback / CGNAT / ULA destinations. */
  allowPrivate: boolean;
  /** Allow plain http:// for generic webhooks. */
  allowHttp: boolean;
  /** Hostnames (exact or `*.suffix`), IPs and CIDRs exempt from the https + private-range rules. */
  allowlist: string[];
  /** Resolver; defaults to dns.lookup({all:true}). Tests inject a fake. */
  lookup?: (hostname: string) => Promise<ResolvedAddress[]>;
  /** Cap on the DNS step; defaults to OUTBOUND_DNS_TIMEOUT_MS. Tests shorten it. */
  lookupTimeoutMs?: number;
  /**
   * TLS certificate verification. UNSET means verify, and that is the only
   * sensible default: an uncertified TLS connection to a management controller
   * hands the chassis password to whoever is listening. Only the `bmc` and `netbox` rules can
   * ever set this false, only through an explicit operator opt-in (a
   * credential's `tlsMode: "insecure"`, or BMC_TLS_INSECURE_DEFAULT), and
   * `requestChecked` hard-refuses to honour it for any other rule.
   */
  tlsVerify?: boolean;
}

/**
 * Upper bound on name resolution. getaddrinfo has no timeout of its own (a dead
 * resolver can stall it for a minute or more), and postJson's request timer
 * only starts once an address is pinned. The alert dispatcher sizes its claim
 * lease from this plus ALERT_OUTBOUND_TIMEOUT_MS.
 */
export const OUTBOUND_DNS_TIMEOUT_MS = 5_000;

/** The destination is refused by policy. Never retryable; the message is safe to store and show. */
export class OutboundBlockedError extends Error {
  readonly code = "OUTBOUND_BLOCKED";
  constructor(message: string) {
    super(message);
    this.name = "OutboundBlockedError";
  }
}

/** The request failed on the wire (DNS, connect, TLS, timeout). Retryable; message is sanitized. */
export class OutboundNetworkError extends Error {
  readonly code = "OUTBOUND_NETWORK";
  constructor(
    message: string,
    readonly timedOut = false,
  ) {
    super(message);
    this.name = "OutboundNetworkError";
  }
}

// ─── Address classification ──────────────────────────────────────────────────

/**
 * Never reachable, whatever the env or allowlist says: link-local (cloud
 * metadata lives at 169.254.169.254 and fd00:ec2::254), "this network",
 * multicast and reserved space.
 */
const ALWAYS_BLOCKED = new net.BlockList();
ALWAYS_BLOCKED.addSubnet("0.0.0.0", 8, "ipv4");
ALWAYS_BLOCKED.addSubnet("169.254.0.0", 16, "ipv4");
ALWAYS_BLOCKED.addSubnet("224.0.0.0", 4, "ipv4");
ALWAYS_BLOCKED.addSubnet("240.0.0.0", 4, "ipv4"); // reserved, includes 255.255.255.255
ALWAYS_BLOCKED.addAddress("::", "ipv6");
ALWAYS_BLOCKED.addSubnet("fe80::", 10, "ipv6");
ALWAYS_BLOCKED.addSubnet("ff00::", 8, "ipv6");
ALWAYS_BLOCKED.addAddress("fd00:ec2::254", "ipv6");

/** Internal ranges: refused unless ALERT_OUTBOUND_ALLOW_PRIVATE or allowlisted. */
const PRIVATE = new net.BlockList();
PRIVATE.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE.addSubnet("127.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("100.64.0.0", 10, "ipv4"); // CGNAT
PRIVATE.addSubnet("192.0.0.0", 24, "ipv4"); // IETF protocol assignments
PRIVATE.addSubnet("198.18.0.0", 15, "ipv4"); // benchmarking
PRIVATE.addAddress("::1", "ipv6");
PRIVATE.addSubnet("fc00::", 7, "ipv6"); // ULA
PRIVATE.addSubnet("fec0::", 10, "ipv6"); // deprecated site-local

/** Expand any valid IPv6 literal into 16 bytes. Assumes net.isIPv6(input). */
function ipv6Bytes(input: string): number[] | null {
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

/**
 * The IPv4 address hidden inside an IPv6 one, if any: mapped (::ffff:a.b.c.d),
 * SIIT (::ffff:0:a.b.c.d), deprecated compatible (::a.b.c.d) and NAT64
 * (64:ff9b::a.b.c.d). Without this, `[::ffff:127.0.0.1]` walks straight past a
 * v4-only blocklist to loopback.
 */
function embeddedIPv4(b: number[]): string | null {
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  const v4 = `${b[12]}.${b[13]}.${b[14]}.${b[15]}`;
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return v4;
  if (zero(0, 8) && b[8] === 0xff && b[9] === 0xff && b[10] === 0 && b[11] === 0) return v4;
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) return v4;
  if (zero(0, 12) && !(zero(12, 15) && (b[15] === 0 || b[15] === 1))) return v4;
  return null;
}

export type AddressClass = "blocked" | "private" | "public";

/** Classify an IP literal. Anything unparseable is "blocked". */
export function classifyAddress(address: string): AddressClass {
  let ip = address.replace(/^\[|\]$/g, "");
  if (net.isIPv6(ip)) {
    const bytes = ipv6Bytes(ip);
    if (!bytes) return "blocked";
    const v4 = embeddedIPv4(bytes);
    if (v4) ip = v4;
  }
  const family = net.isIPv4(ip) ? "ipv4" : net.isIPv6(ip) ? "ipv6" : null;
  if (!family) return "blocked";
  if (ALWAYS_BLOCKED.check(ip, family)) return "blocked";
  if (PRIVATE.check(ip, family)) return "private";
  return "public";
}

// ─── Policy ──────────────────────────────────────────────────────────────────

let policyOverride: OutboundPolicy | null = null;
let envPolicy: OutboundPolicy | null = null;
let metricsPolicy: OutboundPolicy | null = null;

/**
 * The env-derived policy, or the test override.
 *
 * Alert channels read ALERT_OUTBOUND_*; the `metrics` rule (GPU / inference
 * endpoint probes) reads INFERENCE_OUTBOUND_* and defaults to allowing private
 * addresses and plain http. That difference is deliberate and worth stating:
 * vLLM and Ollama listen on plain http on a LAN address almost always, and the
 * URL is typed in by the operator exactly like a server's IP, so requiring
 * ALERT_OUTBOUND_ALLOW_PRIVATE would mean an operator could not monitor their
 * GPU fleet without also widening what a webhook may reach. What is NOT relaxed
 * for either rule: link-local/metadata/reserved addresses (always refused), DNS
 * rebinding (the checked address is the pinned address), redirect following, and
 * the response size cap.
 */
let bmcPolicy: OutboundPolicy | null = null;
let objectStorePolicy: OutboundPolicy | null = null;
let otelPolicy: OutboundPolicy | null = null;

/**
 * The OTLP/trace-exporter rule (T3-OTEL). It follows the `metrics`/INFERENCE
 * precedent, not BMC's: a self-hosted collector almost always lives on a
 * private LAN address over plain http, and the URL is typed in by an admin
 * exactly like a probe endpoint — so `OTEL_OUTBOUND_ALLOW_PRIVATE` and
 * `OTEL_OUTBOUND_ALLOW_HTTP` default to true, and a separate knob set keeps
 * enabling trace export from silently widening what an alert webhook may
 * reach. What is NOT relaxed: link-local/metadata/reserved addresses are
 * refused even when allowlisted (an OTLP payload does not belong on a cloud
 * metadata endpoint and neither does an attacker-selected one), every DNS
 * answer is checked, the socket is pinned to the checked address, redirects
 * are never followed, and the response body is capped.
 */
function getOtelPolicy(): OutboundPolicy {
  otelPolicy ??= {
    allowPrivate: env.OTEL_OUTBOUND_ALLOW_PRIVATE,
    allowHttp: env.OTEL_OUTBOUND_ALLOW_HTTP,
    allowlist: env.OTEL_OUTBOUND_ALLOWLIST.split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  };
  return otelPolicy;
}

/**
 * The Redfish/BMC policy, computed on its own so the guard for every other
 * purpose stays untouched. Rules, in order of how much they cost to satisfy:
 *
 *  1. **Allowlist-only, empty by default.** A BMC target must appear in
 *     `BMC_OUTBOUND_ALLOWLIST` (hostname, `*.suffix`, IP or CIDR) or the request
 *     is refused before a packet is sent. There is deliberately NO
 *     `BMC_OUTBOUND_ALLOW_PRIVATE`: "it is on my LAN" is the whole reason BMCs are
 *     unreachable for the generic webhook rule, so a blanket switch would let any
 *     holder of `bmc.control` walk the internal network. So reaching a BMC needs
 *     two independent things: the permission AND an entry an operator wrote.
 *  2. **https only.** Redfish over plaintext would put the BMC login on the wire
 *     in base64. There is no opt-in to allow it; vendors are required to do
 *     HTTPS by the DMTF spec RackMap implements.
 *  3. **Never the usual relaxations, unchanged.** link-local/metadata/reserved
 *     addresses (169.254.169.254, fd00:ec2::254, …) are refused even when
 *     allowlisted; redirects are never followed; DNS answers are all checked and
 *     the socket pinned; the response body is capped.
 *
 * A refused target is a `OutboundBlockedError` whose message names the env var
 * that would allow it — the caller turns it into a "blocked, reason: …" result.
 */
function getBmcPolicy(): OutboundPolicy {
  bmcPolicy ??= {
    allowPrivate: false,
    allowHttp: false,
    allowlist: env.BMC_OUTBOUND_ALLOWLIST.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean),
    tlsVerify: !env.BMC_TLS_INSECURE_DEFAULT,
  };
  return bmcPolicy;
}

let netboxPolicy: OutboundPolicy | null = null;

/**
 * The NetBox publish policy (T3-A). Follows the BMC precedent exactly:
 *
 *  1. **Allowlist-only, empty by default.** A NetBox base URL must match an
 *     entry in `NETBOX_ALLOWED_CIDRS` (hostname, `*.suffix`, IP or CIDR) or the
 *     request is refused before a packet is sent. There is deliberately NO
 *     allow-everything-private switch: a target's URL is editable by anyone with
 *     `netbox.manage`, and each request carries a CMDB write token — a blanket
 *     "private is fine" would turn that permission into an internal port scanner
 *     with a stolen login attached. The difference from BMC is only in the
 *     expected *contents*: self-hosted NetBoxes live on private networks, so
 *     operators put their DC's RFC1918 CIDRs here.
 *  2. **https by default.** The token rides in a header on every call. Plain
 *     http needs `NETBOX_ALLOW_HTTP=true` AND the destination allowlisted —
 *     both, for a lab box, never either alone.
 *  3. **Unchanged relaxations: none.** link-local / metadata / reserved
 *     addresses (169.254.169.254, fd00:ec2::254, …) are refused even when
 *     allowlisted; redirects are never followed; DNS answers are all checked and
 *     the socket pinned; responses are size-capped.
 */
function getNetBoxPolicy(): OutboundPolicy {
  netboxPolicy ??= {
    allowPrivate: false,
    allowHttp: env.NETBOX_ALLOW_HTTP,
    allowlist: env.NETBOX_ALLOWED_CIDRS.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean),
    tlsVerify: !env.NETBOX_TLS_INSECURE,
  };
  return netboxPolicy;
}

/**
 * The T3-B object-storage policy. Deliberately a THIRD switch set (its own
 * `_ALLOW_PRIVATE` / `_ALLOW_HTTP` / `_ALLOWLIST`) rather than a reuse of the
 * webhook or metrics one: an install running MinIO on the LAN has to open
 * private addresses for object storage, and that must not silently widen where
 * an alert webhook or an inference probe may be pointed. What is NOT relaxed
 * for it, unchanged from every other rule: link-local / metadata / reserved
 * refusal even when allowlisted, DNS answers all checked, socket pinned,
 * redirects never followed, TLS always verified (no insecure opt-in exists for
 * this rule — a plaintext endpoint is opted into via `_ALLOW_HTTP` and says so
 * in the docs), and responses bounded by the caller.
 */
function getObjectStorePolicy(): OutboundPolicy {
  objectStorePolicy ??= {
    allowPrivate: env.OBJECTSTORE_OUTBOUND_ALLOW_PRIVATE,
    allowHttp: env.OBJECTSTORE_OUTBOUND_ALLOW_HTTP,
    allowlist: env.OBJECTSTORE_OUTBOUND_ALLOWLIST.split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  };
  return objectStorePolicy;
}

/**
 * The hosts the `cloud` rule talks to without further configuration: the real
 * public management APIs of the five providers the sync feature knows about.
 * `*.googleapis.com` and `*.amazonaws.com` are broad by necessity — GCP compute
 * and EC2 endpoints are per-region hostnames — but both refuse to resolve into
 * private space and TLS still verifies the certificate for the name. OVH's API
 * is served from several regional hosts (eu.api.ovh.com, ca.api.ovh.com,
 * us.api.ovh.com, and the legacy api.ovh.com), hence the two suffixes.
 */
const CLOUD_PROVIDER_HOSTS = [
  "api.hetzner.cloud",
  "api.digitalocean.com",
  "*.ovh.com",
  "*.ovh.net",
  "*.amazonaws.com",
  "*.googleapis.com",
  "accounts.google.com", // service-account OAuth2 token endpoint (GCP)
];

let cloudPolicy: OutboundPolicy | null = null;

/**
 * The cloud-sync policy: the vendor hosts above plus anything the operator adds
 * via CLOUD_SYNC_ALLOWLIST; https only; private space refused with no env
 * switch. A cloud token is a long-lived read credential to somebody's billing
 * account — the last thing it should be able to do is be steered (by DNS, by a
 * rogue allowlist entry, by a hostile mirror) into the LAN. Tests inject a
 * policy with a fake `lookup` and `allowPrivate: true` to reach a loopback
 * stand-in, same seam as the BMC tests.
 */
function getCloudPolicy(): OutboundPolicy {
  cloudPolicy ??= {
    allowPrivate: false,
    allowHttp: false,
    allowlist: [...CLOUD_PROVIDER_HOSTS, ...env.CLOUD_SYNC_ALLOWLIST.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean)],
  };
  return cloudPolicy;
}

/** Test-only: forget the memoised cloud policy so an env change takes effect. */
export function resetCloudPolicyCacheForTests(): void {
  cloudPolicy = null;
}

export function getOutboundPolicy(rule: OutboundRule = "webhook"): OutboundPolicy {
  if (policyOverride) return policyOverride;
  if (rule === "bmc") return getBmcPolicy();
  if (rule === "netbox") return getNetBoxPolicy();
  if (rule === "objectstore") return getObjectStorePolicy();
  if (rule === "cloud") return getCloudPolicy();
  if (rule === "otel") return getOtelPolicy();
  if (rule === "idp") return getIdpPolicy();
  if (rule === "metrics") {
    metricsPolicy ??= {
      allowPrivate: env.INFERENCE_OUTBOUND_ALLOW_PRIVATE,
      allowHttp: env.INFERENCE_OUTBOUND_ALLOW_HTTP,
      allowlist: env.INFERENCE_OUTBOUND_ALLOWLIST.split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    };
    return metricsPolicy;
  }
  envPolicy ??= {
    allowPrivate: env.ALERT_OUTBOUND_ALLOW_PRIVATE,
    allowHttp: env.ALERT_OUTBOUND_ALLOW_HTTP,
    allowlist: env.ALERT_OUTBOUND_ALLOWLIST.split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  };
  return envPolicy;
}

/** Test-only: forget the memoised BMC policy so an env change takes effect. */
export function resetBmcPolicyCacheForTests(): void {
  bmcPolicy = null;
}

/** Test-only: forget the memoised NetBox policy so an env change takes effect. */
export function resetNetBoxPolicyCacheForTests(): void {
  netboxPolicy = null;
}

/** Test-only: forget the memoised object-store policy so an env change takes effect. */
export function resetObjectStorePolicyCacheForTests(): void {
  objectStorePolicy = null;
}

/** Test-only: forget the memoised OTEL policy so an env change takes effect. */
export function resetOtelPolicyCacheForTests(): void {
  otelPolicy = null;
}

let idpPolicy: OutboundPolicy | null = null;

/**
 * The T4-AUTH identity-provider policy (OIDC discovery, JWKS fetch, token
 * exchange). A fourth independent switch set again — an install pointed at a
 * Keycloak on the LAN opens private space for SSO and must not thereby open it
 * for an alert webhook.
 *
 * The stakes here are the highest of any outbound lane: the URL we fetch under
 * this rule comes from an admin-entered `issuer`, and the response we consume is
 * trusted enough to mint sessions. So unlike the object-store and metrics lanes
 * (whose `_ALLOW_PRIVATE` env defaults to false too, but is *meant* to be
 * switched on for MinIO/GPU hosts), this lane additionally keeps the exact-host
 * allowlist as the escape hatch: pointing an issuer at the cloud metadata IP is
 * a credential-theft primitive, `169.254.169.254`, link-local and reserved space
 * stay refused even when listed (that check runs before allowPrivate in
 * assertAddressAllowed and is not configurable for any rule).
 */
function getIdpPolicy(): OutboundPolicy {
  idpPolicy ??= {
    allowPrivate: env.AUTH_IDP_OUTBOUND_ALLOW_PRIVATE,
    allowHttp: env.AUTH_IDP_OUTBOUND_ALLOW_HTTP,
    allowlist: (env.AUTH_IDP_OUTBOUND_ALLOWLIST ?? "").split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  };
  return idpPolicy;
}

/** Test-only: forget the memoised IdP policy so an env change takes effect. */
export function resetIdpPolicyCacheForTests(): void {
  idpPolicy = null;
}

/** Test-only: replace the process-wide policy (null restores the env policy). */
export function setOutboundPolicyForTests(policy: OutboundPolicy | null): void {
  policyOverride = policy;
}

function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

function hostAllowlisted(host: string, policy: OutboundPolicy): boolean {
  return policy.allowlist.some((entry) => {
    if (entry.includes("/") || net.isIP(entry)) return false;
    if (entry.startsWith("*.")) return host.endsWith(entry.slice(1)) && host.length > entry.length - 1;
    return host === entry;
  });
}

function addressAllowlisted(address: string, policy: OutboundPolicy): boolean {
  const family = net.isIPv4(address) ? "ipv4" : "ipv6";
  for (const entry of policy.allowlist) {
    try {
      if (entry.includes("/")) {
        const [base, bits] = entry.split("/");
        if (!base || !bits || !net.isIP(base)) continue;
        const list = new net.BlockList();
        list.addSubnet(base, Number(bits), net.isIPv4(base) ? "ipv4" : "ipv6");
        if (list.check(address, family)) return true;
      } else if (net.isIP(entry) && entry === address.toLowerCase()) {
        return true;
      }
    } catch {
      // A malformed allowlist entry allows nothing.
    }
  }
  return false;
}

/** Which env-var family to name in a refusal, per rule. */
function envPrefixFor(rule: OutboundRule): string {
  if (rule === "metrics") return "INFERENCE";
  if (rule === "bmc") return "BMC";
  // The var is NETBOX_ALLOWED_CIDRS, not NETBOX_OUTBOUND_ALLOWLIST; assertAddressAllowed
  // appends "_OUTBOUND_ALLOW_PRIVATE", a switch NetBox deliberately does not have,
  // so the netbox lane throws its own message in checkOutboundUrl before this is
  // ever reached for a non-allowlisted address.
  if (rule === "netbox") return "NETBOX";
  if (rule === "objectstore") return "OBJECTSTORE";
  if (rule === "cloud") return "CLOUD_SYNC";
  if (rule === "otel") return "OTEL";
  if (rule === "idp") return "AUTH_IDP";
  return "ALERT";
}

function assertAddressAllowed(address: string, policy: OutboundPolicy, hostIsAllowlisted: boolean, envPrefix = "ALERT"): void {
  const cls = classifyAddress(address);
  if (cls === "blocked") {
    throw new OutboundBlockedError("Destination address is link-local, metadata, multicast or reserved and is always refused");
  }
  if (cls === "private" && !policy.allowPrivate && !hostIsAllowlisted && !addressAllowlisted(address, policy)) {
    throw new OutboundBlockedError(
      `Destination resolves to a private or loopback address (set ${envPrefix}_OUTBOUND_ALLOW_PRIVATE or allowlist it)`,
    );
  }
}

const SLACK_HOSTS = ["hooks.slack.com", "hooks.slack-gov.com"];
const DISCORD_HOSTS = [
  "discord.com",
  "discordapp.com",
  "ptb.discord.com",
  "canary.discord.com",
  "ptb.discordapp.com",
  "canary.discordapp.com",
];
const TEAMS_SUFFIXES = [".logic.azure.com", ".powerplatform.com", ".webhook.office.com"];
const PAGERDUTY_HOSTS = ["events.pagerduty.com", "events.eu.pagerduty.com"];
const TELEGRAM_HOSTS = ["api.telegram.org"];

export interface CheckedUrl {
  url: URL;
  host: string;
  /** The host (not an IP) is on the allowlist, which exempts it from https/private rules. */
  allowlisted: boolean;
}

/**
 * Synchronous checks: scheme, credentials, per-type host policy and — for IP
 * literals — the address itself. Throws OutboundBlockedError with a message
 * that never echoes the URL.
 */
export function checkOutboundUrl(rawUrl: string, rule: OutboundRule, policy: OutboundPolicy = getOutboundPolicy(rule)): CheckedUrl {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new OutboundBlockedError("Not a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new OutboundBlockedError("Only http(s) URLs are supported");
  }
  if (url.username || url.password) {
    throw new OutboundBlockedError("Credentials in the URL are not supported; use a custom header instead");
  }
  const host = normalizeHost(url.hostname);
  const allowlisted = hostAllowlisted(host, policy);
  const https = url.protocol === "https:";

  const fixed = (hosts: string[], label: string, pathOk = true) => {
    if (!hosts.includes(host) || !https || !pathOk) {
      throw new OutboundBlockedError(`${label} URLs must be https://${hosts[0]}/…`);
    }
  };

  switch (rule) {
    case "slack":
      // Slack proper, or an allowlisted Slack-compatible receiver (Mattermost, Rocket.Chat…).
      if (SLACK_HOSTS.includes(host)) {
        if (!https) throw new OutboundBlockedError("Slack webhook URLs must use https");
      } else if (!allowlisted) {
        throw new OutboundBlockedError("Slack webhooks must be on hooks.slack.com (or an allowlisted host)");
      }
      break;
    case "discord":
      if (!DISCORD_HOSTS.includes(host) || !https || !url.pathname.startsWith("/api/webhooks/")) {
        throw new OutboundBlockedError("Discord webhook URLs must be https://discord.com/api/webhooks/…");
      }
      break;
    case "teams":
      if (!https || !TEAMS_SUFFIXES.some((s) => host.endsWith(s) && host.length > s.length)) {
        throw new OutboundBlockedError(
          "Teams Workflows URLs must be https on *.logic.azure.com, *.powerplatform.com or *.webhook.office.com",
        );
      }
      break;
    case "pagerduty":
      fixed(PAGERDUTY_HOSTS, "PagerDuty", url.pathname === "/v2/enqueue");
      break;
    case "telegram":
      fixed(TELEGRAM_HOSTS, "Telegram", url.pathname.startsWith("/bot"));
      break;
    case "webhook":
    case "metrics":
    case "objectstore":
    case "idp":
      // Generic destination: the address class is still checked (see the tail
      // of this function), but no fixed-host requirement applies.
      break;
    case "otel":
      // The otel policy (loopback/private-only, no redirects) is enforced in
      // the tail of this function; no fixed-host requirement applies.
      break;
    case "bmc": {
      // Strictest rule here: https always, and the target must be allowlisted
      // (by hostname, IP or CIDR) whatever its address class. See getBmcPolicy.
      if (!https) {
        throw new OutboundBlockedError("Redfish/BMC URLs must use https; plaintext would expose the BMC credential and there is no opt-in for it");
      }
      const covered = allowlisted || (net.isIP(host) && addressAllowlisted(host, policy));
      if (!covered) {
        throw new OutboundBlockedError("This BMC address is not on BMC_OUTBOUND_ALLOWLIST, so RackMap will not contact it");
      }
      break;
    }
    case "netbox": {
      // The T3-A rule: allowlist-only whatever the address class (the BMC
      // precedent), https unless the operator explicitly opened http for a lab
      // box (policy.allowHttp = NETBOX_ALLOW_HTTP), and the token is attached
      // ONLY after these checks pass. See getNetBoxPolicy.
      const covered = allowlisted || (net.isIP(host) && addressAllowlisted(host, policy));
      if (!covered) {
        throw new OutboundBlockedError("This NetBox address is not on NETBOX_ALLOWED_CIDRS, so RackMap will not contact it");
      }
      if (!https && !policy.allowHttp) {
        throw new OutboundBlockedError("NetBox URLs must use https; the API token would travel in plaintext. Set NETBOX_ALLOW_HTTP=true only for an isolated lab instance.");
      }
      break;
    }

    case "cloud": {
      // Provider APIs are https, and the hosts are a known set (built-in
      // vendor hosts + CLOUD_SYNC_ALLOWLIST). An IP literal is only accepted
      // when explicitly allowlisted (tests, operator endpoints): a cloud API
      // is a DNS name, and being handed an IP is itself the anomaly worth
      // refusing. Private/metadata addresses are refused by the address check
      // below with no override — policy.allowPrivate is false and cannot be
      // raised, so the `hostIsAllowlisted` exemption in assertAddressAllowed
      // is the ONLY way a loopback answer passes, and that is the test seam.
      if (!https) {
        throw new OutboundBlockedError("Cloud provider APIs must use https; a provider token must never travel in plaintext");
      }
      {
        const covered = allowlisted || (net.isIP(host) && addressAllowlisted(host, policy));
        if (!covered) {
          throw new OutboundBlockedError(
            "This host is not a known cloud provider API endpoint (add it to CLOUD_SYNC_ALLOWLIST if it is an operator-run endpoint)",
          );
        }
      }
      break;
    }
  }

  if (!https && !policy.allowHttp && !allowlisted && !(net.isIP(host) && addressAllowlisted(host, policy))) {
    throw new OutboundBlockedError(`URLs must use https (set ${envPrefixFor(rule)}_OUTBOUND_ALLOW_HTTP or allowlist the host)`);
  }
  if (net.isIP(host)) assertAddressAllowed(host, policy, allowlisted, envPrefixFor(rule));
  return { url, host, allowlisted };
}

async function defaultLookup(hostname: string): Promise<ResolvedAddress[]> {
  const res = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return res.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
}

/**
 * Address-level check for the REDFISH-INDEPENDENT half of T2-2: the IPMI lane
 * (`ipmitool` over UDP/623) cannot go through `requestChecked`, so it gets the same
 * policy decision by asking this function instead.
 *
 * It reuses the `bmc` rule verbatim — the same `BMC_OUTBOUND_ALLOWLIST`, the same
 * empty-means-nothing default, and the same always-refused link-local /
 * metadata / reserved space — because there is no second allowlist to forget to
 * tighten. It does NOT duplicate any of that logic: it calls the same
 * `hostAllowlisted` / `addressAllowlisted` / `classifyAddress` the https path
 * uses, so the two lanes cannot drift.
 *
 * What it cannot do is check DNS, because it is given the address the operator
 * typed, not a resolution of it. A name is therefore only accepted when it (or a
 * `*.` suffix covering it) is allowlisted, which is the same rule https applies
 * before resolving; the actual resolution risk is closed for Redfish by the pin
 * below and, for IPMI, is inherent to the protocol's UDP transport. Documented as
 * such in CONFIGURATION.md.
 *
 * Throws `OutboundBlockedError` with the same "which env var would allow this"
 * phrasing; callers turn it into a `blocked, reason:` result.
 */
export function checkBmcAddressAllowed(address: string, policy: OutboundPolicy = getOutboundPolicy("bmc")): { address: string; allowlisted: boolean } {
  const host = normalizeHost(address);
  if (!host) throw new OutboundBlockedError("No BMC address is configured for this server");

  const literal = net.isIP(host);
  const allowlisted = literal ? addressAllowlisted(host, policy) : hostAllowlisted(host, policy);

  // Refused whatever the allowlist says, exactly as the https lane does. A BMC
  // address must never be cloud metadata or link-local — a chassis is not a
  // metadata endpoint, so there is no legitimate reason to want this.
  if (literal && classifyAddress(host) === "blocked") {
    throw new OutboundBlockedError("Destination address is link-local, metadata, multicast or reserved and is always refused");
  }
  if (!allowlisted) {
    throw new OutboundBlockedError("This BMC address is not on BMC_OUTBOUND_ALLOWLIST, so RackMap will not contact it");
  }
  return { address: host, allowlisted };
}

/**
 * Full check including DNS: every address the name resolves to must pass (a
 * mixed answer is refused rather than raced). Returns the address to pin to.
 */
export async function assertAllowedOutboundUrl(
  rawUrl: string,
  rule: OutboundRule,
  policy: OutboundPolicy = getOutboundPolicy(rule),
): Promise<CheckedUrl & { pinned: ResolvedAddress }> {
  const checked = checkOutboundUrl(rawUrl, rule, policy);
  if (net.isIP(checked.host)) {
    return { ...checked, pinned: { address: checked.host, family: net.isIPv6(checked.host) ? 6 : 4 } };
  }
  const lookupTimeoutMs = policy.lookupTimeoutMs ?? OUTBOUND_DNS_TIMEOUT_MS;
  let addresses: ResolvedAddress[];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A lookup that loses the race keeps running in the libuv pool; its answer is dropped.
    addresses = await Promise.race([
      (policy.lookup ?? defaultLookup)(checked.host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new OutboundNetworkError(`DNS lookup timed out after ${lookupTimeoutMs}ms`, true)),
          lookupTimeoutMs,
        );
      }),
    ]);
  } catch (err) {
    if (err instanceof OutboundNetworkError) throw err;
    const code = (err as { code?: string }).code ?? "ENOTFOUND";
    throw new OutboundNetworkError(`DNS lookup failed (${code})`);
  } finally {
    clearTimeout(timer);
  }
  if (addresses.length === 0) throw new OutboundNetworkError("DNS lookup returned no addresses");
  const prefix = envPrefixFor(rule);
  for (const a of addresses) assertAddressAllowed(a.address, policy, checked.allowlisted, prefix);
  return { ...checked, pinned: addresses[0]! };
}

export interface OutboundRequestOptions {
  rule: OutboundRule;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxResponseBytes?: number;
  policy?: OutboundPolicy;
}

export interface PostJsonOptions extends OutboundRequestOptions {}

export interface OutboundResponse {
  status: number;
  headers: Record<string, string>;
  /** At most maxResponseBytes of the body, decoded as UTF-8. */
  body: string;
}

let insecureWarned = false;
function warnInsecureTlsOnce(): void {
  if (insecureWarned) return;
  insecureWarned = true;
  console.warn(
    "[bmc/netbox] TLS certificate verification is DISABLED for Redfish and/or " +
      "NetBox connections. A machine between RackMap and the target could " +
      "capture the BMC password or the NetBox API token and impersonate the " +
      "target. Set the credential's tlsMode back to \"secure\" (preferred) or " +
      "unset BMC_TLS_INSECURE_DEFAULT / NETBOX_TLS_INSECURE.",
  );
}

/** Test-only: re-arm the one-time insecure-TLS warning. */
export function resetInsecureTlsWarningForTests(): void {
  insecureWarned = false;
}

/**
 * Policy-checked, address-pinned HTTP request. `body` non-null sends a request
 * with that body; null sends none. Resolves with any HTTP status (the caller
 * classifies it); rejects with OutboundBlockedError (policy) or
 * OutboundNetworkError (wire). Redirects are never followed — a 3xx comes back
 * as a status for the caller to refuse.
 *
 * The shared internals behind every outbound entry point, so the SSRF guard
 * exists exactly ONCE: no caller can reach the socket without going through
 * `assertAllowedOutboundUrl`, and the method list is the closed
 * `OutboundMethod` union rather than an arbitrary string.
 */
async function requestChecked(
  rawUrl: string,
  method: OutboundMethod,
  body: string | Buffer | null,
  opts: OutboundRequestOptions & {
    /**
     * "text" (default) decodes up to `maxResponseBytes` as UTF-8 and TRUNCATES
     * silently — fine for an alert webhook's 4 KB classification window.
     * "buffer" keeps the bytes verbatim and, together with `strictMaxBytes`,
     * reports an oversized answer instead of truncating it: a half-read backup
     * download that looks complete is worse than a failed one.
     */
    responseMode?: "text" | "buffer";
    strictMaxBytes?: boolean;
    /** Extra headers not to be shadowed by the JSON content-type default (object storage sets its own). */
    rawHeaders?: boolean;
  },
): Promise<OutboundResponse & { bodyBuffer?: Buffer; maxBytesExceeded?: boolean }> {
  const policy = opts.policy ?? getOutboundPolicy(opts.rule);
  const { url, host, pinned } = await assertAllowedOutboundUrl(rawUrl, opts.rule, policy);
  const timeoutMs =
    opts.timeoutMs ??
    (opts.rule === "bmc"
      ? env.BMC_REDFISH_TIMEOUT_MS
      : opts.rule === "netbox"
        ? env.NETBOX_TIMEOUT_MS
        : opts.rule === "objectstore"
          ? env.OBJECTSTORE_TIMEOUT_MS
          : env.ALERT_OUTBOUND_TIMEOUT_MS);
  const maxBytes = opts.maxResponseBytes ?? 4096;
  const isHttps = url.protocol === "https:";
  const transport = isHttps ? https : http;
  const asBuffer = opts.responseMode === "buffer";
  const strict = asBuffer && opts.strictMaxBytes === true;

  // TLS verification. Verified unless the policy explicitly turns it off.
  //
  // `bmc` may turn it off from the env (BMC_TLS_INSECURE_DEFAULT), and
  // `netbox` from NETBOX_TLS_INSECURE — both ship throwaway certificates and
  // an operator opts in explicitly. `cloud` may be unverified ONLY from a
  // policy object the caller hands in (today: tests standing in for a
  // unified-control-plane endpoint behind an internal CA); getCloudPolicy()
  // never sets tlsVerify, so no env var can cause it. Object storage may never
  // relax it at all: its SigV4 Authorization header is worth more than a
  // Redfish login.
  const insecureAllowed =
    (opts.rule === "bmc" || opts.rule === "netbox" || opts.rule === "cloud") && policy.tlsVerify === false;
  if (insecureAllowed) {    // Loud, and once per process: this is a real downgrade, not a tuning knob.
    warnInsecureTlsOnce();
  }

  // Pinned resolver: whatever net.connect asks for, it gets the address we checked.
  // Handles both callback shapes (autoSelectFamily asks with {all:true}).
  const lookup = ((_host: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) => {
    if (options?.all) cb(null, [{ address: pinned.address, family: pinned.family }]);
    else cb(null, pinned.address, pinned.family);
  }) as unknown as net.LookupFunction;

  return new Promise<OutboundResponse & { bodyBuffer?: Buffer; maxBytesExceeded?: boolean }>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const headers: Record<string, string | number> = { "user-agent": "RackMap/1.0", ...opts.headers };
    if (body !== null) {
      // A JSON content-type is right for postJson and wrong for a pg_dump
      // upload; `rawHeaders` (the object-store path) keeps whatever the caller
      // signed. content-length is always the true byte length of THIS body.
      if (!opts.rawHeaders) headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(body));
    }

    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: host,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        lookup,
        agent: false,
        ...(isHttps ? { rejectUnauthorized: !insecureAllowed } : {}),
        ...(isHttps && !net.isIP(host) ? { servername: host } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let overflow = false;
        const done = () =>
          finish(() => {
            const outHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (v !== undefined) outHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
            }
            const raw = Buffer.concat(chunks);
            resolve({
              status: res.statusCode ?? 0,
              headers: outHeaders,
              body: raw.toString("utf8"),
              ...(asBuffer ? { bodyBuffer: raw, maxBytesExceeded: overflow } : {}),
            });
          });
        res.on("data", (chunk: Buffer) => {
          if (strict) {
            // A strict caller treats "bigger than the cap" as failure, so an
            // oversized download can never masquerade as a complete one.
            if (size + chunk.length > maxBytes) {
              overflow = true;
              done();
              res.destroy();
              return;
            }
            chunks.push(chunk);
            size += chunk.length;
            return;
          }
          if (size >= maxBytes) return;
          const room = maxBytes - size;
          const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
          chunks.push(slice);
          size += slice.length;
          if (size >= maxBytes) {
            // Enough to classify the response; do not buffer an attacker-sized body.
            done();
            res.destroy();
          }
        });
        res.on("end", done);
        res.on("error", done);
        res.on("close", done);
      },
    );

    const timer = setTimeout(() => {
      finish(() => reject(new OutboundNetworkError(`Timed out after ${timeoutMs}ms`, true)));
      req.destroy();
    }, timeoutMs);

    req.on("error", (err: NodeJS.ErrnoException) => {
      // Never the message: it can carry the host, and for some errors the path.
      finish(() => reject(new OutboundNetworkError(`Request failed (${err.code ?? "network error"})`)));
    });
    req.end(body ?? undefined);
  });
}

/**
 * POST a JSON body to a policy-checked URL, pinned to the checked address.
 * Kept as its own entry point because alert channels depend on it.
 */
export async function postJson(rawUrl: string, body: string, opts: PostJsonOptions): Promise<OutboundResponse> {
  return requestChecked(rawUrl, "POST", body, opts);
}

/**
 * PATCH a JSON body. NetBox's update semantics are PATCH-per-object (T3-A);
 * same guard, same caps, same refusal of metadata addresses.
 */
export async function patchJson(rawUrl: string, body: string, opts: PostJsonOptions): Promise<OutboundResponse> {
  return requestChecked(rawUrl, "PATCH", body, opts);
}

/**
 * GET a policy-checked URL, pinned to the checked address. For read-only probes
 * (GPU metrics endpoints). Same caps, same refusal of metadata addresses.
 */
export async function getBounded(rawUrl: string, opts: OutboundRequestOptions): Promise<OutboundResponse> {
  return requestChecked(rawUrl, "GET", null, opts);
}

export interface ObjectRequestOptions extends Omit<OutboundRequestOptions, "rule"> {
  /** Buffer the response bytes verbatim and FAIL (maxBytesExceeded) on overflow instead of truncating. */
  binary?: boolean;
}

export interface ObjectResponse extends OutboundResponse {
  /** Present when `binary: true`: the exact bytes received. */
  bodyBuffer?: Buffer;
  /** True when `binary: true` and the peer sent more than `maxResponseBytes`. */
  maxBytesExceeded?: boolean;
}

/**
 * The object-storage entry point (T3-B). Same single guard as everything else —
 * allowlisted/address-class-checked destination, every DNS answer verified,
 * socket pinned, redirects never followed, TLS verified — plus the pieces the
 * S3 API needs that `postJson`/`getBounded` cannot express:
 *
 *   - the method set S3 uses (GET/HEAD/POST/PUT/DELETE);
 *   - a binary request body signed by the caller (the SAME Buffer is what goes
 *     on the wire, so its sha256 equals the `x-amz-content-sha256` that was
 *     signed — the fake S3 server in the object-store tests rejects a mismatch);
 *   - caller-controlled headers that are NOT rewritten (a PUT whose
 *     content-type silently changed after signing would fail signature
 *     validation);
 *   - a strict byte cap for downloads: an oversized response is reported as
 *     `maxBytesExceeded`, never as a truncated success.
 *
 * A 3xx comes back as a status to be refused, and this function has no way to
 * follow it. The "a redirect cannot leak the Authorization header" property is
 * asserted in object-store tests by a fake server that answers PUT/GET with a
 * 307 to a sink host and checks the sink never saw the credential.
 */
export async function objectRequest(
  rawUrl: string,
  method: OutboundMethod,
  body: Buffer | null,
  opts: ObjectRequestOptions,
): Promise<ObjectResponse> {
  return requestChecked(rawUrl, method, body, {
    ...opts,
    rule: "objectstore",
    rawHeaders: true,
    ...(opts.binary ? { responseMode: "buffer" as const, strictMaxBytes: true } : {}),
  });
}

// ─── T3-C: active subnet discovery (TCP, not HTTP) ───────────────────────────

/**
 * Active scanning is the one feature in RackMap that sends unsolicited packets
 * to addresses nobody typed into a server row, so it gets its own decision
 * function — and it deliberately lives HERE, next to the classification tables
 * it depends on, rather than in the scan engine, because the worst bug
 * available to this product is a scan pointed at a cloud metadata address or
 * somebody else's internet range. `checkBmcAddressAllowed` is the precedent for
 * this shape: same policy, function callable from a non-HTTP lane.
 *
 * ── The rules, in order ──────────────────────────────────────────────────────
 *  1. `classifyAddress()` FIRST, unchanged: link-local / metadata
 *     (169.254.169.254, fd00:ec2::254), "this network", multicast and reserved
 *     space are refused even when explicitly entered in DISCOVERY_ALLOWED_CIDRS.
 *     There is no `allowBlocked` flag and no way to add one — a scan range that
 *     covers metadata space must fail, not warn. That is why an operator who
 *     types 169.254.0.0/16 gets a refusal naming the range class, and why the
 *     whole /16 cannot be smuggled in as 169.254.169.0/24 either: the address
 *     of every probe is individually classified.
 *  2. Then the operator allowlist, `DISCOVERY_ALLOWED_CIDRS`:
 *       - empty (default)  -> private RFC1918 / loopback-ish / CGNAT / ULA only.
 *                            "public" addresses (i.e. somebody else's network)
 *                            are refused. That asymmetry is the point: with no
 *                            configuration RackMap can map the network IT IS
 *                            PLUGGED INTO, and nothing on the internet.
 *       - non-empty        -> the address must fall inside one of the listed
 *                            CIDRs (which may include public space the operator
 *                            has explicitly declared theirs).
 *     Malformed allowlist entries allow nothing, as everywhere else in this file.
 *
 * A refusal is `OutboundBlockedError`, whose message names the env var that
 * would change the answer; the scan engine turns it into a per-scan error, not
 * a crash, and the `discovery.target_blocked` audit row keeps the range.
 */
export interface DiscoveryPolicy {
  /** Parsed DISCOVERY_ALLOWED_CIDRS. Empty array = "private space only". */
  allowRanges: CidrAllowRange[];
}

export interface CidrAllowRange {
  raw: string;
  /** Parsed CIDR; null = malformed entry, which allows nothing. */
  cidr: { network: string; prefix: number; family: 4 | 6 } | null;
}

let discoveryPolicy: DiscoveryPolicy | null = null;

/** Parse DISCOVERY_ALLOWED_CIDRS once. Malformed entries are kept and never match. */
export function getDiscoveryPolicy(): DiscoveryPolicy {
  discoveryPolicy ??= {
    allowRanges: env.DISCOVERY_ALLOWED_CIDRS.split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((raw) => ({ raw, cidr: parseCidrEntry(raw) })),
  };
  return discoveryPolicy;
}

/** Test-only: forget the memoised discovery policy so an env change takes effect. */
export function resetDiscoveryPolicyCacheForTests(): void {
  discoveryPolicy = null;
}

/**
 * Minimal CIDR parse for allowlist entries (`10.0.0.0/24`, `fd00::/64`).
 * Deliberately not shared with lib/cidr.ts: the allowlist must stay permissive
 * about host bits (an operator writing 10.0.5.7/24 means the /24) and must not
 * throw, because a bad entry is a misconfiguration to be diagnosed, not a crash
 * at boot. lib/cidr.ts is the scanner's parser and is strict.
 */
function parseCidrEntry(raw: string): CidrAllowRange["cidr"] {
  const slash = raw.lastIndexOf("/");
  if (slash <= 0) return null;
  const host = raw.slice(0, slash);
  const prefixText = raw.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixText)) return null;
  const prefix = Number(prefixText);
  const family = net.isIPv4(host) ? 4 : net.isIPv6(host) && !host.includes("%") && !host.includes(".") ? 6 : 0;
  if (!family) return null;
  const bits = family === 4 ? 32 : 128 as number;
  if (prefix > bits) return null;
  // Normalise so containment maths works: mask off host bits.
  const bytes = family === 4 ? ipv4Bytes(host) : ipv6Bytes(host);
  if (!bytes) return null;
  const totalBits = family === 4 ? 32 : 128;
  for (let i = prefix; i < totalBits; i += 1) setBit(bytes, i, 0);
  return { network: family === 4 ? bytesToIpv4(bytes) : bytesToIpv6(bytes), prefix, family: family as 4 | 6 };
}

/** Read a bit (0-based, MSB-first across the whole array). */
function getBit(bytes: number[], index: number): number {
  return ((bytes[Math.floor(index / 8)] ?? 0) >> (7 - (index % 8))) & 1;
}

function setBit(bytes: number[], index: number, value: number): void {
  const i = Math.floor(index / 8);
  const mask = 1 << (7 - (index % 8));
  const current = bytes[i] ?? 0;
  bytes[i] = value ? current | mask : current & ~mask;
}

function ipv4Bytes(address: string): number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    bytes.push(n);
  }
  return bytes;
}

function bytesToIpv4(bytes: number[]): string {
  return bytes.join(".");
}

function bytesToIpv6(bytes: number[]): string {
  const words: number[] = [];
  for (let i = 0; i < 8; i += 1) words.push(((bytes[i * 2] ?? 0) << 8) | (bytes[i * 2 + 1] ?? 0));
  // Fold the longest zero run, so `fd00::/64` and `fd00:0:0:0:0:0:0:0/64` agree.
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
  // `map` passes the ELEMENT, not the index — formatting `words[i]` here with the
  // element as `i` renders every address as "0::0".
  const text = (word: number) => word.toString(16);
  if (bestStart < 0) return words.map(text).join(":");
  return `${words.slice(0, bestStart).map(text).join(":")}::${words.slice(bestStart + bestLen).map(text).join(":")}`;
}

function addressBytes(address: string, family: 4 | 6): number[] | null {
  return family === 4 ? ipv4Bytes(address) : ipv6Bytes(address);
}

export interface DiscoveryAddressDecision {
  address: string;
  allowed: boolean;
  /** Why a refusal happened, safe to store/show. Null when allowed. */
  reason: string | null;
}

/**
 * Decide whether ONE address may be actively probed. `port` is only used to
 * phrase the refusal. Never throws for a policy answer — the scan engine calls
 * this per address and needs a value, not a try/catch.
 */
export function checkDiscoveryAddressAllowed(
  address: string,
  policy: DiscoveryPolicy = getDiscoveryPolicy(),
): DiscoveryAddressDecision {
  const host = normalizeHost(address);
  const family: 4 | 6 | 0 = net.isIPv4(host) ? 4 : net.isIPv6(host) ? 6 : 0;
  if (!family) {
    return { address: host, allowed: false, reason: "not an IP address; a scan target must be a literal address inside a scan range" };
  }
  // Rule 1 — no configuration, and no allowlist entry, can open metadata space.
  if (classifyAddress(host) === "blocked") {
    return { address: host, allowed: false, reason: "link-local, cloud metadata, multicast or reserved space is never scanned" };
  }
  const cls = classifyAddress(host);

  // Rule 2 — the operator allowlist, if any.
  if (policy.allowRanges.length > 0) {
    const bytes = addressBytes(host, family as 4 | 6);
    if (!bytes) return { address: host, allowed: false, reason: "address could not be parsed" };
    for (const range of policy.allowRanges) {
      if (!range.cidr || range.cidr.family !== family) continue;
      if (containsCidr(range.cidr, bytes)) {
        return { address: host, allowed: true, reason: null };
      }
    }
    const listed = policy.allowRanges.map((r) => r.raw).join(", ");
    return {
      address: host,
      allowed: false,
      reason: `not inside DISCOVERY_ALLOWED_CIDRS (${listed})`,
    };
  }

  // No allowlist configured: private space only, never public space.
  if (cls === "public") {
    return { address: host, allowed: false, reason: "public address space is not scanned unless DISCOVERY_ALLOWED_CIDRS names the range" };
  }
  return { address: host, allowed: true, reason: null };
}

/** Does `range` contain the address `bytes` (same family, already normalised)? */
function containsCidr(range: { network: string; prefix: number }, bytes: number[]): boolean {
  const base = addressBytes(range.network, range.network.includes(":") ? 6 : 4);
  if (!base) return false;
  for (let i = 0; i < range.prefix; i += 1) {
    if (getBit(base, i) !== getBit(bytes, i)) return false;
  }
  return true;
}

/**
 * Range-level gate for the API, called BEFORE a scan is created: the whole CIDR
 * must be scannable. Refuses a range that merely OVERLAPS metadata space, so
 * 169.254.0.0/16 is rejected as a range rather than silently producing 65k
 * individually-refused addresses and a scan that looks like it worked.
 *
 * Returns the normalised CIDR text on success. Throws OutboundBlockedError.
 */
export function assertDiscoveryRangeAllowed(
  cidr: { network: string; prefix: number; family: 4 | 6 },
  policy: DiscoveryPolicy = getDiscoveryPolicy(),
): string {
  const canonical = `${cidr.network}/${cidr.prefix}`;
  const bytes = addressBytes(cidr.network, cidr.family);
  if (!bytes) throw new OutboundBlockedError("Scan range could not be parsed");

  // Any overlap with always-refused space kills the whole range.
  for (const blocked of ALWAYS_BLOCKED_RANGES) {
    if (blocked.family !== cidr.family) continue;
    if (rangesOverlap(blocked, cidr, bytes)) {
      throw new OutboundBlockedError(
        `Scan range ${canonical} includes ${blocked.raw}, which is link-local / cloud metadata / reserved space and is never scanned`,
      );
    }
  }
  if (policy.allowRanges.length > 0) {
    const covered = policy.allowRanges.some((r) => r.cidr && r.cidr.family === cidr.family && containsCidr(r.cidr, bytes));
    if (!covered) {
      const listed = policy.allowRanges.map((r) => r.raw).join(", ");
      throw new OutboundBlockedError(`Scan range ${canonical} is not inside DISCOVERY_ALLOWED_CIDRS (${listed})`);
    }
    return canonical;
  }
  if (classifyAddress(cidr.network) === "public") {
    throw new OutboundBlockedError(`Scan range ${canonical} is public address space; set DISCOVERY_ALLOWED_CIDRS to declare it yours`);
  }
  return canonical;
}

/**
 * The always-refused ranges, in the form the range gate can test overlap
 * against. Mirrors ALWAYS_BLOCKED above — kept here as data so the overlap test
 * has explicit bounds to name in the refusal message.
 */
const ALWAYS_BLOCKED_RANGES: { raw: string; network: string; prefix: number; family: 4 | 6 }[] = [
  { raw: "0.0.0.0/8", network: "0.0.0.0", prefix: 8, family: 4 },
  { raw: "169.254.0.0/16 (cloud metadata / link-local)", network: "169.254.0.0", prefix: 16, family: 4 },
  { raw: "224.0.0.0/4 (multicast)", network: "224.0.0.0", prefix: 4, family: 4 },
  { raw: "240.0.0.0/4 (reserved)", network: "240.0.0.0", prefix: 4, family: 4 },
  { raw: "::/128", network: "::", prefix: 128, family: 6 },
  { raw: "fe80::/10 (link-local)", network: "fe80::", prefix: 10, family: 6 },
  { raw: "ff00::/8 (multicast)", network: "ff00::", prefix: 8, family: 6 },
  { raw: "fd00:ec2::/64 (EC2 IPv6 metadata)", network: "fd00:ec2::", prefix: 64, family: 6 },
];

/** Pure range overlap; both sides are normalised and same-family. */
function rangesOverlap(
  a: { network: string; prefix: number },
  b: { network: string; prefix: number },
  bBytes: number[],
): boolean {
  const aBytes = addressBytes(a.network, a.network.includes(":") ? 6 : 4);
  if (!aBytes) return false;
  const shallow = Math.min(a.prefix, b.prefix);
  for (let i = 0; i < shallow; i += 1) {
    if (getBit(aBytes, i) !== getBit(bBytes, i)) return false;
  }
  return true;
}
